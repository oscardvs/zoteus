import { callMCPTool } from '../runtime.js';

/**
 * Search Zotero items : Search or list items in a Zotero library or collection. Quick search via `q` (`qmode`: titleCreatorYear=default, matches title/creator/year only; fields=every item field, tags, notes and annotations, but not attachment full text, fast even on a miss; everything=fields plus attachment full text, slow on a large library). For presence checks ("is X in my library?"): a default-mode `q` that matches nothing retries in `fields`, then in `everything` if that is empty too, so terms in other fields or only inside PDF text don't false-negative; pin `qmode` explicitly to disable. To check a report numbe
 * Params: q, qmode, itemType, tag, collectionKey, top, since, includeTrashed, sort, direction, limit, start, response_format, library_type, library_id.
 */
export function searchItems(input: Record<string, unknown> = {}): Promise<any> {
  return callMCPTool('zotero_search_items', input);
}
