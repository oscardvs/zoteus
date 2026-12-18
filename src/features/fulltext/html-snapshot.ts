/**
 * Text from an HTML snapshot: a web page Zotero saved as an attachment (an `imported_url`
 * with content type text/html), which is what the Zotero Connector stores when a page has
 * no PDF to offer. Newsletters, blog posts, preprint landing pages and most of the open web
 * reach a library this way, and Zotero indexes them; until this, a snapshot it had NOT
 * indexed yet was answered with "not a readable PDF or EPUB" and an instruction to open it
 * in Zotero, when stripping the tags is all it takes.
 *
 * Two shapes arrive. A snapshot is normally a single HTML file (the Connector inlines its
 * images and styles into it), and that file is what the desktop app and the storage folder
 * hand over. Zotero cloud storage keeps a snapshot zipped, though, and older snapshots are
 * a page beside a folder of resources, so the file can also arrive as a zip: then the page
 * named by the attachment's own file name is read, else every HTML file in the archive, in
 * name order.
 *
 * Nothing here throws: a file that yields no text comes back as null, the same degrade the
 * PDF and EPUB readers make, because the caller's job is to explain the miss.
 */

import { htmlToText } from '../../lib/html-text.js';
import { looksLikeZip, readZip } from './epub.js';

/** The same cap as a PDF or an EPUB: a page that size is an archive, not an article. */
export const DEFAULT_HTML_MAX_BYTES = 20 * 1024 * 1024; // 20 MB

/**
 * The page decoded in its declared character set, from a `<meta charset>` or an http-equiv
 * content type in its head, when the runtime can decode it. A snapshot saved from an older
 * site in windows-1252 decoded as UTF-8 turns every accented letter into a replacement
 * character.
 */
function decodePage(bytes: Uint8Array): string {
  // Byte for byte, so no decoder has to exist before the right one is known.
  const head = String.fromCharCode(...bytes.subarray(0, 2048));
  const label = /<meta\b[^>]*\bcharset\s*=\s*["']?\s*([\w.:-]+)/i.exec(head)?.[1];
  if (label) {
    try {
      return new TextDecoder(label).decode(bytes);
    } catch {
      // A label the runtime does not know; UTF-8 is the web's default and the best guess.
    }
  }
  return new TextDecoder('utf-8').decode(bytes);
}

/** Readable text from one HTML document's bytes, or '' when it holds none. */
function pageText(bytes: Uint8Array): string {
  return htmlToText(decodePage(bytes));
}

/** The last path segment of a zip entry name, which always uses forward slashes. */
function entryBase(name: string): string {
  return name.slice(name.lastIndexOf('/') + 1);
}

/**
 * The text of an HTML snapshot, plain or zipped, or null when there is none to read.
 *
 * `mainFile` is the attachment's `filename`, which names the page inside a zipped snapshot;
 * without a match every HTML entry is read, which at least returns the text.
 */
export function extractHtmlSnapshotText(
  bytes: Uint8Array,
  opts: { mainFile?: string; maxBytes?: number } = {},
): string | null {
  if (bytes.byteLength > (opts.maxBytes ?? DEFAULT_HTML_MAX_BYTES)) return null;
  if (!looksLikeZip(bytes)) return pageText(bytes) || null;
  let archive: ReturnType<typeof readZip>;
  try {
    archive = readZip(bytes);
  } catch {
    return null;
  }
  if (!archive) return null;
  const pages = archive
    .names()
    .filter((n) => /\.x?html?$/i.test(n))
    .sort();
  const wanted = opts.mainFile ? entryBase(opts.mainFile) : undefined;
  const main = wanted ? pages.find((n) => entryBase(n) === wanted) : undefined;
  const texts: string[] = [];
  for (const name of main ? [main] : pages) {
    const raw = archive.read(name);
    const text = raw ? pageText(raw) : '';
    if (text) texts.push(text);
  }
  return texts.length ? texts.join('\n\n') : null;
}
