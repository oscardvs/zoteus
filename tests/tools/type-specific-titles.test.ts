import { describe, it, expect, vi } from 'vitest';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { itemTitle } from '../../src/api/item-title.js';
import searchItems from '../../src/tools/search-items.js';
import getItem from '../../src/tools/get-item.js';
import { cslItemData } from '../../src/features/notes/citations.js';
import { nodeSqliteAvailable, sqliteIndexPath } from '../../src/features/search/factory.js';

/**
 * #134: three item types keep Zotero's base `title` field under their own name, and their
 * records carry no `title` key at all: `caseName` (case), `nameOfAct` (statute) and
 * `subject` (email), as api.zotero.org/itemTypeFields lists them. Every reader that took
 * `data.title` showed a treaty or a judgment as "(untitled)", and the search index never
 * held its name, so it could not be found by it.
 */

const UNCLOS = {
  key: 'UNCLOS22',
  version: 7,
  data: {
    key: 'UNCLOS22',
    itemType: 'statute',
    nameOfAct: 'United Nations Convention on the Law of the Sea',
    shortTitle: 'UNCLOS',
    dateEnacted: '1982',
    creators: [],
  },
};
const CASE = {
  key: 'NICACASE',
  data: { key: 'NICACASE', itemType: 'case', caseName: 'Military and Paramilitary Activities in and against Nicaragua' },
};
const EMAIL = { key: 'EMAIL234', data: { key: 'EMAIL234', itemType: 'email', subject: 'Draft chapter three' } };

describe('itemTitle (#134)', () => {
  it('reads the type-specific title fields', () => {
    expect(itemTitle(UNCLOS.data)).toBe('United Nations Convention on the Law of the Sea');
    expect(itemTitle(CASE.data)).toBe('Military and Paramilitary Activities in and against Nicaragua');
    expect(itemTitle(EMAIL.data)).toBe('Draft chapter three');
  });

  it('prefers title, and answers undefined rather than a blank or a non-string', () => {
    expect(itemTitle({ title: 'Deep Learning', subject: 'x' })).toBe('Deep Learning');
    expect(itemTitle({ title: '   ', nameOfAct: 'Act' })).toBe('Act');
    expect(itemTitle({ title: 42 })).toBeUndefined();
    expect(itemTitle({ itemType: 'statute' })).toBeUndefined();
    expect(itemTitle(undefined)).toBeUndefined();
  });
});

describe('tools show the title of a statute, a case and an email (#134)', () => {
  it('zotero_search_items lists them by name, not "(untitled)"', async () => {
    const router = vi.fn(async () => ({ data: [UNCLOS, CASE, EMAIL], totalResults: 3, lastModifiedVersion: 7 }));
    const res = await searchItems.handler(
      { q: '31363' },
      { router: { searchItems: router, defaultLibrary: () => ({ type: 'user', id: 1 }) } } as any,
    );
    const titles = (res.structuredContent?.items as any[]).map((i) => i.title);
    expect(titles).toEqual([
      'United Nations Convention on the Law of the Sea',
      'Military and Paramilitary Activities in and against Nicaragua',
      'Draft chapter three',
    ]);
  });

  it("zotero_get_item's summary names the item", async () => {
    const res = await getItem.handler({ item_key: 'NICACASE' }, {
      router: {
        getItem: vi.fn(async () => CASE),
        getItemChildren: vi.fn(async () => ({ data: [], totalResults: 0, lastModifiedVersion: 0 })),
        defaultLibrary: () => ({ type: 'user', id: 1 }),
      },
    } as any);
    const text = (res.content as any[]).map((c) => c.text ?? '').join('\n');
    expect(text).toContain('Military and Paramilitary Activities in and against Nicaragua');
    expect(text).not.toContain('(no title)');
  });

  it('a citation preview built from the record carries the title', () => {
    expect(cslItemData(UNCLOS, 'http://zotero.org/users/1/items/UNCLOS22').title).toBe(
      'United Nations Convention on the Law of the Sea',
    );
  });
});

describe('the search index holds the name of a statute (#134)', () => {
  const sqliteIt = nodeSqliteAvailable() ? it : it.skip;
  sqliteIt('finds a statute by words of its name and reports that name', async () => {
    const { SqliteSearchIndex } = await import('../../src/features/search/sqlite-index.js');
    const path = sqliteIndexPath(join(mkdtempSync(join(tmpdir(), 'zoteus-134-')), 'search-index.json'));
    const index = new SqliteSearchIndex({
      embedder: null,
      logger: { debug() {}, info() {}, warn() {}, error() {} },
      path,
    });
    await index.open();
    await index.build([
      UNCLOS,
      CASE,
      { key: 'BOOK2345', data: { key: 'BOOK2345', itemType: 'book', title: 'Tidal models of estuaries' } },
    ]);
    const hits = await index.query('convention law of the sea', { limit: 5, mode: 'keyword' });
    await index.close();
    expect(hits[0]?.itemKey).toBe('UNCLOS22');
    expect(hits[0]?.title).toBe('United Nations Convention on the Law of the Sea');
  });
});
