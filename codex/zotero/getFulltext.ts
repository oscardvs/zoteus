import { callMCPTool } from '../runtime.js';

/**
 * Get attachment full text / passages / outline (read-only) : Retrieve an item's PDF, EPUB or HTML-snapshot text for grounding. Pass a parent `item_key` (its best readable attachment is chosen automatically: a PDF first, then an EPUB, then a saved web page, stored files before linked ones; web links are skipped because they store no file, and when one attachment yields no text the next is tried) or an attachment key (read exactly as named). With `query`, returns the top relevant passages with locators (char offsets, nearest section, and a page); with `page_range` (3, "3", "3-7", "pp. 3-7" or "3 to 7"), returns just those pages, re-extracted from the PDF
 * Params: item_key, query, page_range, outline, max_passages, max_chars, precise_pages, fallback, ocr, library_type, library_id.
 */
export function getFulltext(input: Record<string, unknown> = {}): Promise<any> {
  return callMCPTool('zotero_get_fulltext', input);
}
