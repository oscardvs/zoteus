import { describe, it, expect } from 'vitest';
import { mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createSearchIndex, nodeSqliteAvailable, sqliteIndexPath } from '../../src/features/search/factory.js';
import { FakeEmbeddingProvider } from '../../src/features/search/embeddings.js';
import type { OwnWordsAccess, SearchIndex } from '../../src/features/search/backend.js';

/**
 * `action:"refresh"`, `scope:"metadata"` (#137). 1.26.2 started reading the names of
 * statutes, cases and emails (#134), which moves no item version in Zotero, so an index
 * built before it keeps those items nameless through every update. The metadata refresh
 * rewrites every held item's metadata and own words and keeps the body passages, with
 * their vectors, relabelled. These tests hold it to that, on both stores.
 */

const silentLogger = { debug() {}, info() {}, warn() {}, error() {} };
const backends: Array<'memory' | 'sqlite'> = nodeSqliteAvailable() ? ['memory', 'sqlite'] : ['memory'];

class RecordingEmbedder extends FakeEmbeddingProvider {
  readonly sent: string[] = [];
  override async embed(texts: string[]): Promise<number[][]> {
    this.sent.push(...texts);
    return super.embed(texts);
  }
}

const UNCLOS = 'United Nations Convention on the Law of the Sea';
const articles = Array.from({ length: 3 }, (_, i) => ({
  key: `K${i}`,
  data: { key: `K${i}`, itemType: 'journalArticle', title: `Paper ${i}`, abstractNote: `Abstract ${i}.` },
}));
/** The statute as the index read it before 1.26.2: the name lives in nameOfAct, which went unread. */
const statuteAsOldRuleSawIt = { key: 'S1', data: { key: 'S1', itemType: 'statute', shortTitle: 'UNCLOS' } };
const statute = { key: 'S1', data: { key: 'S1', itemType: 'statute', nameOfAct: UNCLOS, shortTitle: 'UNCLOS' } };
const body = (key: string) => `Body text of ${key} on maritime zones and the continental shelf. `.repeat(30);

const pager = (items: any[], version: number) => async (start: number) => ({
  items: items.slice(start, start + 100),
  totalResults: items.length,
  lastModifiedVersion: version,
});

const ownWords = (notes: Record<string, string>): OwnWordsAccess => ({
  childVersions: async () => new Map(Object.keys(notes).map((k, i) => [`N${k}`, i + 1])),
  itemsFor: async () => new Set(Object.keys(notes)),
  textsFor: async (key) => (notes[key] ? [{ key: `N${key}`, kind: 'note', text: notes[key]! }] : []),
});

async function open(jsonPath: string, backend: 'memory' | 'sqlite', embedder = new RecordingEmbedder()) {
  return createSearchIndex({ embedder, logger: silentLogger, backend, jsonPath });
}

/**
 * Build the index the way a Zoteus before 1.26.2 left it: the statute nameless, and no
 * `itemTextVersion` in the file, which is what every index written before #137 looks like.
 */
async function buildLegacyIndex(jsonPath: string, backend: 'memory' | 'sqlite') {
  const index = await open(jsonPath, backend);
  const built = await index.buildIncremental(pager([...articles, statuteAsOldRuleSawIt], 10), {
    versionBackend: 'local',
    fulltextFor: async (key) => body(key),
    ownWords: ownWords({ K0: 'My note on paper zero.', S1: 'Read Part V on the exclusive economic zone.' }),
  });
  expect(built.state).toBe('done');
  expect(built.fulltextPassages).toBeGreaterThan(0);
  expect(built.vectors).toBe(built.documents);
  await index.close();
  if (backend === 'sqlite') {
    const { DatabaseSync } = createRequire(import.meta.url)('node:sqlite');
    const db = new DatabaseSync(sqliteIndexPath(jsonPath));
    db.prepare("DELETE FROM meta WHERE key = 'itemTextVersion'").run();
    db.close();
  } else {
    const data = JSON.parse(readFileSync(jsonPath, 'utf8'));
    delete data.itemTextVersion;
    writeFileSync(jsonPath, JSON.stringify(data));
  }
  return built;
}

const refreshOpts = (notes: Record<string, string>) => ({
  backend: 'local' as const,
  fetchChanged: pager([...articles, statute], 12),
  liveKeys: async () => new Set([...articles.map((a) => a.key), 'S1']),
  scope: 'metadata' as const,
  ownWords: ownWords(notes),
});

describe.each(backends)('metadata-only refresh, action:"refresh" scope:"metadata" (%s)', (backend) => {
  it('names the statute, keeps every body passage and its vector, and re-embeds only changed text', async () => {
    const jsonPath = join(mkdtempSync(join(tmpdir(), 'zoteus-meta-refresh-')), 'search-index.json');
    const built = await buildLegacyIndex(jsonPath, backend);

    const embedder = new RecordingEmbedder();
    let index: SearchIndex = await open(jsonPath, backend, embedder);
    // The status says what is wrong and which call fixes it, before anything runs.
    const before = index.buildStatus();
    expect(before.untitledItems).toBe(1);
    expect(before.metadataNotice).toMatch(/scope:"metadata"/);
    // Words only the statute's name holds: nothing in the index can match them yet.
    expect(await index.query('Nations Convention', { mode: 'keyword' })).toHaveLength(0);

    const s = await index.updateIncremental(
      refreshOpts({ K0: 'My note on paper zero.', S1: 'Read Part V on the exclusive economic zone.' }),
    );
    expect(s.state).toBe('done');
    expect(s.scope).toBe('metadata');
    expect(s.itemsFetched).toBe(4);
    // Nothing about the body text moved: same passages, all still embedded.
    expect(s.fulltextPassages).toBe(built.fulltextPassages);
    expect(s.fulltextItems).toBe(built.fulltextItems);
    // Plus one: under the old rule the nameless statute had no metadata text at all.
    expect(s.documents).toBe(built.documents + 1);
    expect(s.vectors).toBe(s.documents);
    // Only the statute's metadata passage changed text, so only it was embedded again.
    expect(embedder.sent.some((t) => t.startsWith('Body text of'))).toBe(false);
    expect(embedder.sent).toHaveLength(1);
    expect(embedder.sent[0]).toContain(UNCLOS);
    // Neither stamp moved: the next update still diffs from the build's versions.
    expect(s.libraryVersion).toBe(built.libraryVersion);
    expect(s.fulltextVersion).toBe(built.fulltextVersion);
    expect(s.untitledItems).toBeUndefined();
    expect(s.updateNotice).toMatch(/Refreshed the metadata, notes and annotations of 4 items/);

    const hits = await index.query('Nations Convention', { mode: 'keyword' });
    expect(hits.map((h) => h.itemKey)).toEqual(['S1']);
    // A body-text hit is shown under the item's new name, not the placeholder.
    const bodyHit = (await index.query('continental shelf maritime zones', { mode: 'keyword', limit: 10 })).find(
      (h) => h.itemKey === 'S1',
    );
    expect(bodyHit?.title).toBe(UNCLOS);
    await index.close();

    // Durable, and the notice does not come back on reopen.
    index = await open(jsonPath, backend);
    const reopened = index.buildStatus();
    expect(reopened.untitledItems).toBeUndefined();
    expect(reopened.vectors).toBe(reopened.documents);
    expect((await index.query('Nations Convention', { mode: 'keyword' })).map((h) => h.itemKey)).toEqual(['S1']);
    await index.close();
  });

  it('rewrites notes that changed and keeps the vectors of the ones that did not', async () => {
    const jsonPath = join(mkdtempSync(join(tmpdir(), 'zoteus-meta-refresh-notes-')), 'search-index.json');
    await buildLegacyIndex(jsonPath, backend);
    const embedder = new RecordingEmbedder();
    const index = await open(jsonPath, backend, embedder);
    const s = await index.updateIncremental(
      refreshOpts({ K0: 'My note on paper zero.', S1: 'Part V now, then Part VI on the shelf.' }),
    );
    expect(s.state).toBe('done');
    expect(s.ownWordsPassages).toBe(2);
    expect(s.vectors).toBe(s.documents);
    // The statute's title passage and its edited note; K0's note is unchanged and kept its vector.
    expect(embedder.sent).toHaveLength(2);
    expect(embedder.sent.some((t) => t.includes('Part VI'))).toBe(true);
    expect(embedder.sent.some((t) => t.includes('paper zero'))).toBe(false);
    await index.close();
  });

  it('keeps the notes it holds when the server indexes no own words', async () => {
    const jsonPath = join(mkdtempSync(join(tmpdir(), 'zoteus-meta-refresh-noown-')), 'search-index.json');
    const built = await buildLegacyIndex(jsonPath, backend);
    const embedder = new RecordingEmbedder();
    const index = await open(jsonPath, backend, embedder);
    const { ownWords: _skip, ...withoutOwnWords } = refreshOpts({});
    const s = await index.updateIncremental(withoutOwnWords);
    expect(s.state).toBe('done');
    expect(s.ownWordsPassages).toBe(built.ownWordsPassages);
    expect(s.vectors).toBe(s.documents);
    expect(embedder.sent).toHaveLength(1);
    await index.close();
  });

  it('leaves items new since the last update to the next update, and removes deleted ones', async () => {
    const jsonPath = join(mkdtempSync(join(tmpdir(), 'zoteus-meta-refresh-new-')), 'search-index.json');
    await buildLegacyIndex(jsonPath, backend);
    const index = await open(jsonPath, backend);
    const added = { key: 'K9', data: { key: 'K9', itemType: 'journalArticle', title: 'Added later' } };
    const library = [articles[0]!, articles[1]!, statute, added];
    const s = await index.updateIncremental({
      ...refreshOpts({}),
      fetchChanged: pager(library, 13),
      liveKeys: async () => new Set(library.map((i) => i.key)),
    });
    expect(s.state).toBe('done');
    expect(s.itemsRemoved).toBe(1);
    expect(s.items).toBe(3);
    expect(s.updateNotice).toMatch(/1 item\(s\) not yet in the index were left for the next action:"update"/);
    expect((await index.query('Added later', { mode: 'keyword' })).map((h) => h.itemKey)).not.toContain('K9');
    await index.close();
  });

  it('says nothing on an index built under the current rule, even with a genuinely untitled item', async () => {
    const jsonPath = join(mkdtempSync(join(tmpdir(), 'zoteus-meta-refresh-current-')), 'search-index.json');
    const index = await open(jsonPath, backend);
    await index.buildIncremental(pager([...articles, statuteAsOldRuleSawIt], 10), { versionBackend: 'local' });
    expect(index.buildStatus().untitledItems).toBeUndefined();
    await index.close();
  });
});
