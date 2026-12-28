import type { ItemQuery, ListResult } from '../api/web-client.js';

export type ReadItems = (query: ItemQuery) => Promise<Pick<ListResult, 'data'>>;
const ITEM_KEY_BATCH = 50;

/**
 * A keyed desktop read can return descendants too. Ask for top-level items or
 * constrain the type so that a PDF's annotations cannot crowd it off the page.
 * Both APIs accept up to 50 keys, and neither promises the requested order.
 */
export async function itemsByKey(
  keys: string[],
  read: ReadItems,
  scope: Pick<ItemQuery, 'includeTrashed'> & ({ top: true } | { itemType: string }),
): Promise<Map<string, any>> {
  const found = new Map<string, any>();
  for (let i = 0; i < keys.length; i += ITEM_KEY_BATCH) {
    const batch = keys.slice(i, i + ITEM_KEY_BATCH);
    const page = await read({ ...scope, itemKey: batch.join(','), limit: batch.length });
    for (const item of page.data) {
      const key = item?.key ?? item?.data?.key;
      if (batch.includes(key)) found.set(key, item);
    }
  }
  return found;
}

/**
 * Resolve the complete set of hits before paging. Zotero already knows how to
 * order dates, names and titles, so keep its order of top-level keys. Only child
 * hits need a body here, and the full-text query runs just once.
 */
export async function matchingWorks(
  matches: string[],
  sortedTop: string[],
  read: ReadItems,
  includeTrashed?: boolean,
): Promise<string[]> {
  const top = new Set(sortedTop);
  const works = new Set(matches);
  const children = matches.filter((key) => !top.has(key));
  const direct = await itemsByKey(children, read, {
    itemType: 'attachment || note',
    includeTrashed,
  });
  const parentOf = (item: any): string | undefined => (item?.data ?? item)?.parentItem;

  // An annotation names its attachment, which can itself be a hit or a standalone PDF.
  const remaining = children.filter((key) => !direct.has(key));
  const annotations = await itemsByKey(remaining, read, { itemType: 'annotation', includeTrashed });
  const missing = new Set<string>();
  for (const annotation of annotations.values()) {
    const key = parentOf(annotation);
    if (key && !top.has(key) && !direct.has(key)) missing.add(key);
  }
  const attachments = await itemsByKey([...missing], read, {
    itemType: 'attachment',
    includeTrashed,
  });
  for (const key of children) {
    let parent = parentOf(direct.get(key) ?? annotations.get(key));
    if (parent && !top.has(parent))
      parent = parentOf(direct.get(parent) ?? attachments.get(parent));
    if (!parent || !top.has(parent)) {
      throw new Error(
        'Zotero did not return every parent needed to count works. Retry the search or omit collapseToParents to see the individual hits.',
      );
    }
    works.add(parent);
  }
  return sortedTop.filter((key) => works.has(key));
}
