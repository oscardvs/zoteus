import { callMCPTool } from '../runtime.js';

/**
 * Attach a file (PDF, snapshot) to an item : Add a stored file attachment (e.g. a PDF full text) under an existing item. Give `parent` (the item key) and exactly one of: `file` (a file the user uploaded in the chat; ChatGPT fills it in with the upload), `url` (a direct link to the file itself; Zoteus downloads it, then stores it), `path` (a file on the machine running Zoteus; on a remote or hosted server that is the server's disk, never the user's, so it cannot work there), or `find_oa: true` (Zoteus looks the parent item's DOI up in OpenAlex and attaches the open-access PDF, if there is one). `find_oa` finds only copies OpenAlex already
 * Params: parent, file, path, url, find_oa, filename, content_type, title, library_type, library_id.
 */
export function attachFile(input: Record<string, unknown> = {}): Promise<any> {
  return callMCPTool('zotero_attach_file', input);
}
