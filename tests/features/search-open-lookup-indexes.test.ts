import { describe, it, expect } from 'vitest';
import { mkdtempSync } from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { nodeSqliteAvailable, sqliteIndexPath } from '../../src/features/search/factory.js';
import type { EmbeddingProvider } from '../../src/features/search/embeddings.js';

/**
 * Opening an index must not read the whole file (2026-12-07).
 *
 * `refreshCounts` runs on every open and asked two questions that only a full pass could
 * answer: how many passages carry a vector (a SCAN of the table, whose rows each hold a
 * 6 KB vector) and which items hold body text (one table lookup per body passage). On a
 * 1.1 GB index that read 884 MB and 757 MB, synchronously; on the hosted server it froze
 * every caller for minutes each time a large tenant's context was rebuilt. These pin the
 * query plans, the upgrade of an index written before the indexes existed, and that the
 * upgrade never makes an open wait on another process's write.
 */

const sqliteIt = nodeSqliteAvailable() ? it : it.skip;
const DatabaseSync = nodeSqliteAvailable()
  ? (createRequire(import.meta.url)('node:sqlite') as typeof import('node:sqlite')).DatabaseSync
  : (undefined as unknown as typeof import('node:sqlite').DatabaseSync);

const COUNT_VECTORS = 'SELECT COUNT(*) AS n FROM passages WHERE vector IS NOT NULL';
const FULLTEXT_ITEMS = "SELECT DISTINCT item_key AS k FROM passages WHERE source = 'fulltext'";

const ITEMS = [
  { key: 'AAAAAAAA', data: { itemType: 'book', title: 'Deep learning', abstractNote: 'neural networks at scale' } },
  { key: 'BBBBBBBB', data: { itemType: 'book', title: 'Shallow water', abstractNote: 'tidal models of estuaries' } },
];

const embedder: EmbeddingProvider = {
  name: 'fake',
  async embed(texts: string[]) {
    return texts.map((t) => Array.from({ length: 8 }, (_, i) => ((t.length + i) % 5) - 2));
  },
};

function logger() {
  const lines: string[] = [];
  const push = (m: unknown) => lines.push(String(m));
  return { lines, debug() {}, info: push, warn: push, error: push };
}

function tmpDbPath(): string {
  return sqliteIndexPath(join(mkdtempSync(join(tmpdir(), 'zoteus-lookup-')), 'search-index.json'));
}

async function openIndex(path: string, log = logger()) {
  const { SqliteSearchIndex } = await import('../../src/features/search/sqlite-index.js');
  const index = new SqliteSearchIndex({ embedder, logger: log, path });
  await index.open();
  return index;
}

function plan(path: string, sql: string): string {
  const db = new DatabaseSync(path, { readOnly: true });
  try {
    return (db.prepare(`EXPLAIN QUERY PLAN ${sql}`).all() as Array<{ detail: string }>).map((r) => r.detail).join('; ');
  } finally {
    db.close();
  }
}

function indexNames(path: string): string[] {
  const db = new DatabaseSync(path, { readOnly: true });
  try {
    return (db.prepare("SELECT name FROM sqlite_master WHERE type = 'index'").all() as Array<{ name: string }>).map(
      (r) => r.name,
    );
  } finally {
    db.close();
  }
}

function dropLookupIndexes(path: string): void {
  const db = new DatabaseSync(path);
  db.exec('DROP INDEX passages_with_vector; DROP INDEX passages_source_item;');
  db.close();
}

describe('opening an index reads its lookup indexes, not the table', () => {
  sqliteIt('answers both open-time questions from an index', async () => {
    const path = tmpDbPath();
    const index = await openIndex(path);
    await index.build(ITEMS);
    await index.close();

    expect(plan(path, COUNT_VECTORS)).toContain('passages_with_vector');
    expect(plan(path, FULLTEXT_ITEMS)).toContain('COVERING INDEX passages_source_item');
  });

  sqliteIt('adds them to an index written before they existed, keeping every count', async () => {
    const path = tmpDbPath();
    const first = await openIndex(path);
    await first.build(ITEMS);
    const before = first.status();
    await first.close();
    dropLookupIndexes(path);
    expect(plan(path, COUNT_VECTORS)).not.toContain('passages_with_vector');

    const again = await openIndex(path);
    const after = again.status();
    await again.close();

    expect(indexNames(path)).toEqual(expect.arrayContaining(['passages_with_vector', 'passages_source_item']));
    expect(after.documents).toBe(before.documents);
    expect(after.vectors).toBe(before.vectors);
    expect(after.vectors).toBeGreaterThan(0);
  });

  sqliteIt('never waits on another process writing: opens without them and adds them next time', async () => {
    const path = tmpDbPath();
    const first = await openIndex(path);
    await first.build(ITEMS);
    await first.close();
    dropLookupIndexes(path);

    const writer = new DatabaseSync(path);
    writer.exec('BEGIN IMMEDIATE');
    const log = logger();
    const started = Date.now();
    const blocked = await openIndex(path, log);
    const waited = Date.now() - started;
    expect(blocked.status().documents).toBeGreaterThan(0);
    await blocked.close();
    writer.exec('ROLLBACK');
    writer.close();

    expect(waited).toBeLessThan(5000);
    expect(log.lines.some((l) => l.includes('was not added'))).toBe(true);
    expect(indexNames(path)).not.toContain('passages_with_vector');

    const later = await openIndex(path);
    await later.close();
    expect(indexNames(path)).toEqual(expect.arrayContaining(['passages_with_vector', 'passages_source_item']));
  });
});
