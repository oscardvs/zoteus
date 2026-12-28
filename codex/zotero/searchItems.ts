import { callMCPTool } from '../runtime.js';

/**
 * Search Zotero items : Search or list items in a Zotero library or collection. Child hits include `parentKey`, `parentTitle`, `parentCreatorSummary` and `parentDate` when available. `top:true` excludes child items and can drop full-text matches found only in PDFs. Use `collapseToParents:true` instead to count, sort and page by work. Quick search via `q` retries an empty title/creator/year search in `fields` (all fields, tags, notes and annotations), then in `everything` (also indexed attachment text, slower). Set `qmode` explicitly to disable retries. On desktop use `fields` for report numbers, ISBNs or archive IDs.
 * Params: q, qmode, itemType, tag, collectionKey, top, collapseToParents, since, includeTrashed, sort, direction, limit, start, response_format, library_type, library_id.
 */
export function searchItems(input: Record<string, unknown> = {}): Promise<any> {
  return callMCPTool('zotero_search_items', input);
}
