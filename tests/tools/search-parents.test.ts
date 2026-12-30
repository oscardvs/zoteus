import { describe, it, expect, vi } from 'vitest';
import type { ItemQuery, LibraryRef } from '../../src/api/web-client.js';
import { loadConfig } from '../../src/config.js';
import { LibraryRouter } from '../../src/router/library-router.js';
import searchItems from '../../src/tools/search-items.js';

const group = { type: 'group', id: 45 };
const attachment = (key: string, parentItem?: string) => ({
  key,
  version: 3,
  data: { itemType: 'attachment', title: 'PDF', parentItem },
});
const issue = (key: string, date: string) => ({
  key,
  version: 8,
  data: {
    itemType: 'magazineArticle',
    title: 'Monthly ' + date,
    date,
    creators: [{ name: 'Editors' }],
  },
});
const recent = issue('BBBBBBBB', '2026');
const old = issue('AAAAAAAA', '1999');
const pdf = attachment('PPPPPPPP', old.key);
const second = attachment('QQQQQQQQ', old.key);
const standalone = attachment('SSSSSSSS');
const note = { key: 'NNNNNNNN', data: { itemType: 'note', parentItem: recent.key } };
const annotation = { key: 'ZZZZZZZZ', data: { itemType: 'annotation', parentItem: pdf.key } };

// Zotero supplies its own top-level sort order. Keyed reads deliberately return the
// opposite order. The search filters would exclude the parents if sent a second time.
function fixture(
  matches: any[],
  top = [recent, old, standalone],
  local = true,
  trashed: any[] = [],
) {
  const trashKeys = vi.fn(async () => trashed.map((item) => item.key));
  const live = top.filter((i) => !trashed.includes(i));
  const catalogue = [...new Map([...matches, ...top, pdf].map((i) => [i.key, i])).values()];
  function select(q: ItemQuery) {
    const visible = q.includeTrashed ? top : live;
    if (q.itemKey) {
      expect(q.q).toBeUndefined();
      expect(q.collectionKey).toBeUndefined();
      expect(q.tag).toBeUndefined();
      expect(q.since).toBeUndefined();
      const names = q.itemKey.split(',');
      expect(names.length).toBeLessThanOrEqual(50);
      return (q.top ? visible : catalogue)
        .filter(
          (i) => names.includes(i.key) && (!q.itemType || q.itemType.includes(i.data.itemType)),
        )
        .reverse();
    }
    if (q.top) return q.q ? [] : visible;
    return q.qmode === 'everything' ? matches : [];
  }
  const listItems = vi.fn(async (q: ItemQuery, lib: LibraryRef) => {
    expect(lib).toEqual(group);
    const rows = select(q);
    const start = q.start ?? 0;
    return {
      data: rows.slice(start, start + (q.limit ?? rows.length)),
      totalResults: rows.length,
      lastModifiedVersion: 42,
    };
  });
  const listItemKeys = vi.fn(async (q: ItemQuery, lib: LibraryRef) => {
    expect(lib).toEqual(group);
    const keys = select(q).map((i) => i.key);
    return { keys, totalResults: keys.length, lastModifiedVersion: 42 };
  });
  const router = new LibraryRouter({
    config: loadConfig({}),
    capabilities: { localApi: local, localGroupIds: [45] } as any,
    local: { listItems, listItemKeys, trashKeys } as any,
    web: {
      listItems: (lib: LibraryRef, q: ItemQuery) => listItems(q, lib),
      listItemKeys: (lib: LibraryRef, q: ItemQuery) => listItemKeys(q, lib),
    } as any,
  });
  const run = (args: Record<string, unknown> = {}) =>
    searchItems.handler({ library_id: 45, q: 'navigation', qmode: 'everything', ...args }, {
      router,
    } as any);
  return { run, listItems, listItemKeys, trashKeys };
}

describe('child hits in zotero_search_items', () => {
  it.each(['concise', 'detailed'])(
    'keeps the original keys and adds parent details in %s and text',
    async (response_format) => {
      const { run, listItems } = fixture([pdf, second, note, standalone]);
      const result = await run({
        response_format,
        includeTrashed: true,
        collectionKey: 'CCCCCCCC',
        tag: 'x',
        since: 9,
      });
      const items = result.structuredContent?.items as any[];
      expect(items[0]).toMatchObject({
        key: pdf.key,
        title: 'PDF',
        creatorSummary: '',
        parentKey: old.key,
        parentTitle: 'Monthly 1999',
        parentCreatorSummary: 'Editors',
        parentDate: '1999',
      });
      expect(items[0].version).toBe(response_format === 'detailed' ? 3 : undefined);
      expect(items[1].parentKey).toBe(old.key);
      expect(items[2].parentTitle).toBe('Monthly 2026');
      expect(items[3]).not.toHaveProperty('parentKey');
      expect(result.content.map((c) => c.text).join(' ')).toContain('Monthly 1999');
      expect(listItems).toHaveBeenCalledTimes(2);
      expect(listItems.mock.calls[1]?.[0]).toMatchObject({
        top: true,
        includeTrashed: true,
        itemKey: 'AAAAAAAA,BBBBBBBB',
      });
    },
  );

  it('uses a parent already on the page and resolves an annotation to its immediate attachment', async () => {
    const { run, listItems } = fixture([old, pdf, annotation]);
    const result = await run();
    expect(result.structuredContent?.items).toMatchObject([
      { key: old.key },
      { parentTitle: 'Monthly 1999' },
      { parentKey: pdf.key, parentTitle: 'PDF' },
    ]);
    expect(listItems).toHaveBeenCalledTimes(1);
  });

  it('still returns the child and parent key if the parent read fails', async () => {
    const { run, listItems } = fixture([pdf]);
    listItems
      .mockResolvedValueOnce({ data: [pdf], totalResults: 1, lastModifiedVersion: 42 })
      .mockRejectedValueOnce(new Error('offline'));
    const res = await run();
    expect(res.structuredContent?.items).toMatchObject([{ key: pdf.key, parentKey: old.key }]);
    expect(res.content?.[0]?.text).toMatch(/parent.*unavailable/i);
  });

  it('warns about top in discovery and on an empty full-text result', async () => {
    const { run, listItems } = fixture([pdf]);
    expect(searchItems.description).toMatch(/top:true.*full.text/i);
    const result = await run({ top: true });
    expect(result.structuredContent?.totalResults).toBe(0);
    expect(result.content?.[0]?.text).toMatch(/collapseToParents/);
    expect(listItems).toHaveBeenCalledTimes(1);
  });

  it('warns when top hides possible PDF hits even if one work matched', async () => {
    const { run, listItems } = fixture([old]);
    listItems.mockResolvedValueOnce({ data: [old], totalResults: 1, lastModifiedVersion: 42 });
    const res = await run({ top: true });
    expect(res.structuredContent?.totalResults).toBe(1);
    expect(res.content[0]?.text).toMatch(/top:true.*collapseToParents:true/);
    expect(listItems).toHaveBeenCalledTimes(1);
  });

  it('keeps 17 matching PDF keys on one work through paging, without note or annotation keys', async () => {
    const files = Array.from('ABCDEFGHIJKLMNPQR', (c) => attachment(c + 'PPPPPPP', old.key));
    const { run, trashKeys } = fixture([...files, old, note, annotation]);
    const opts = { collapseToParents: true, limit: 1 };
    const first = await run(opts);
    expect(first.structuredContent).toMatchObject({
      totalResults: 2,
      items: [{ key: recent.key }],
    });
    expect((first.structuredContent?.items as any[])[0]).not.toHaveProperty(
      'matchedAttachmentKeys',
    );
    const page = await run({ ...opts, start: 1 });
    expect(page.structuredContent).toMatchObject({
      totalResults: 2,
      items: [{ key: old.key, matchedAttachmentKeys: files.map((i) => i.key) }],
    });
    expect(trashKeys).not.toHaveBeenCalled();
  });

  it('excludes a hit under a trashed work and restores it only with includeTrashed', async () => {
    const { run, trashKeys } = fixture([pdf, note], [recent, old], true, [old]);
    const res = await run({ collapseToParents: true });
    expect(res.structuredContent).toMatchObject({ totalResults: 1, items: [{ key: recent.key }] });
    expect(res.structuredContent).not.toHaveProperty('unresolvedHits');
    expect(trashKeys).toHaveBeenCalledWith(group);
    const all = await run({ collapseToParents: true, includeTrashed: true });
    expect(all.structuredContent).toMatchObject({
      totalResults: 2,
      items: [{ key: recent.key }, { key: old.key, matchedAttachmentKeys: [pdf.key] }],
    });
    expect(trashKeys).toHaveBeenCalledTimes(1);
  });

  it('returns zero works when the only hit is confirmed in the trash', async () => {
    const { run } = fixture([pdf], [], true, [pdf]);
    const res = await run({ collapseToParents: true });
    expect(res.structuredContent).toMatchObject({ totalResults: 0, items: [] });
    expect(res.structuredContent).not.toHaveProperty('unresolvedHits');
  });

  it.each([true, false])(
    'keeps resolvable works and flags incomplete totals (local=%s)',
    async (local) => {
      const { run } = fixture([pdf, note, second], [recent], local);
      const res = await run({ collapseToParents: true });
      expect(res.structuredContent).toMatchObject({
        totalResults: 1,
        unresolvedHits: 2,
        items: [{ key: recent.key }],
      });
      expect(res.content[0]?.text).toMatch(/incomplete/i);
    },
  );

  it('explains conflicting options before searching', async () => {
    const { run, listItems } = fixture([pdf]);
    const result = await run({ top: true, collapseToParents: true });
    expect(result.isError).toBe(true);
    expect(result.content?.[0]?.text).toMatch(/top.*collapseToParents/);
    expect(listItems).not.toHaveBeenCalled();
  });

  it.each([true, false])(
    'groups all matches before sorting and paging (local=%s)',
    async (local) => {
      const { run, listItemKeys } = fixture(
        [pdf, second, old, standalone, note, annotation],
        undefined,
        local,
      );
      const opts = {
        collapseToParents: true,
        limit: 2,
        sort: 'date',
        direction: 'desc',
        response_format: 'detailed',
        collectionKey: 'CCCCCCCC',
        tag: 'science',
        since: 4,
        includeTrashed: true,
      };
      const first = await run(opts);
      expect(first.structuredContent).toMatchObject({
        totalResults: 3,
        libraryVersion: 42,
        items: [
          { key: recent.key, version: 8 },
          { key: old.key, version: 8 },
        ],
      });
      expect(listItemKeys).toHaveBeenCalledWith(
        expect.objectContaining({
          top: true,
          sort: 'date',
          direction: 'desc',
          includeTrashed: true,
        }),
        group,
      );
      const next = await run({ ...opts, start: 2 });
      expect(next.structuredContent).toMatchObject({
        totalResults: 3,
        items: [{ key: standalone.key }],
      });
    },
  );

  it('resolves an annotation even when its attachment did not match and preserves cloud mode substitution', async () => {
    const { run } = fixture([annotation], undefined, false);
    const result = await run({ qmode: 'fields', collapseToParents: true });
    expect(result.structuredContent).toMatchObject({
      qmode: 'everything',
      totalResults: 1,
      items: [{ key: old.key }],
    });
  });

  it('repeats automatic broadening on subsequent pages of works', async () => {
    const { run } = fixture([pdf, note]);
    const result = await run({ qmode: undefined, collapseToParents: true, limit: 1, start: 1 });
    expect(result.structuredContent).toMatchObject({
      qmode: 'everything',
      broadened: true,
      totalResults: 2,
      items: [{ key: old.key }],
    });
  });

  it('does not silently count an unresolved child as zero works', async () => {
    const { run } = fixture([pdf], []);
    await expect(run({ collapseToParents: true })).rejects.toThrow(/omit collapseToParents/);
  });

  it('enriches only this page and handles an absent parent without losing a child', async () => {
    const { run, listItems } = fixture([pdf, note], [old]);
    const result = await run({ start: 1, limit: 1 });
    expect(result.structuredContent).toMatchObject({
      totalResults: 2,
      items: [{ key: note.key, parentKey: recent.key }],
    });
    expect(listItems.mock.calls[1]?.[0].itemKey).toBe(recent.key);
    expect(result.content[0]?.text).toMatch(/unavailable/);
  });

  it('counts 210 PDF hits as 170 works and finds the newest on a later raw page', async () => {
    const keys = (n: number) =>
      n
        .toString(8)
        .replace(/[0-7]/g, (d) => String(Number(d) + 2))
        .padStart(7, 'A');
    const issues = Array.from({ length: 170 }, (_, i) => issue('B' + keys(i), String(1850 + i)));
    const hits = Array.from({ length: 210 }, (_, i) =>
      attachment('P' + keys(i), issues[i % 170]!.key),
    );
    const { run, listItemKeys } = fixture(hits, issues.slice().reverse());
    const result = await run({
      collapseToParents: true,
      qmode: undefined,
      sort: 'date',
      direction: 'desc',
      limit: 100,
    });
    expect(result.structuredContent).toMatchObject({
      totalResults: 170,
      qmode: 'everything',
      broadened: true,
    });
    expect((result.structuredContent?.items as any[]).map((i) => i.key)).toEqual(
      issues
        .reverse()
        .slice(0, 100)
        .map((i) => i.key),
    );
    expect(listItemKeys.mock.calls.filter(([q]) => q.qmode === 'everything')).toHaveLength(1);
  });
});
