import type { ItemQuery, ListResult } from '../api/web-client.js';

export type ReadItems = (query: ItemQuery) => Promise<Pick<ListResult, 'data'>>;
const ITEM_KEY_BATCH = 50;

export interface ItemSearchResult extends ListResult {
  /** Direct attachment hits by work, only for a grouped search. */
  matchedAttachmentKeys?: Map<string, string[]>;
  /** Hits whose work could not be established, excluding confirmed trash. */
  unresolvedHits?: number;
}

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
  readTrash?: () => Promise<string[]>,
) {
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
  const matchedAttachmentKeys = new Map<string, string[]>();
  let trash: Set<string> | undefined;
  let unresolvedHits = 0;
  for (const key of children) {
    const hit = direct.get(key);
    const immediate = parentOf(hit ?? annotations.get(key));
    const work =
      immediate && !top.has(immediate)
        ? parentOf(direct.get(immediate) ?? attachments.get(immediate))
        : immediate;
    if (!work || !top.has(work)) {
      // The unfiltered search and a keyed lookup can disagree about a child.
      // Check trash only on that path. An absent key alone does not prove deletion.
      if (!includeTrashed && readTrash && !trash) {
        trash = new Set(await readTrash().catch(() => []));
      }
      if (trash?.has(key) || (immediate && trash?.has(immediate)) || (work && trash?.has(work)))
        continue;
      unresolvedHits++;
      continue;
    }
    works.add(work);
    if ((hit?.data ?? hit)?.itemType === 'attachment') {
      const keys = matchedAttachmentKeys.get(work);
      if (keys) keys.push(key);
      else matchedAttachmentKeys.set(work, [key]);
    }
  }
  const keys = sortedTop.filter((key) => works.has(key));
  if (unresolvedHits && !keys.length) {
    throw new Error(
      'Zotero could not resolve any matching work. Retry the search or omit collapseToParents to see the individual hits.',
    );
  }
  return { keys, matchedAttachmentKeys, unresolvedHits };
}
