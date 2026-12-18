import type { ToolContext } from '../../registry/registry.js';
import type { LibraryRef } from '../../api/web-client.js';
import { looksLikeZip } from '../fulltext/epub.js';
import { DEFAULT_PRECISE_MAX_BYTES } from '../fulltext/pdf-pages.js';
import { loadAttachmentBytes, type AttachmentByteSource } from './bytes.js';
import { itemTitle } from '../../api/item-title.js';

/**
 * From an item key to the file a reading tool should open.
 *
 * Every tool that reads a document (`zotero_get_fulltext` for its text, `zotero_pdf_images`
 * for its pages and figures) starts the same way: the caller names a parent item or an
 * attachment, the best readable attachment is picked, its bytes are fetched from whichever
 * source can produce them, and what those bytes actually are is decided from the bytes
 * themselves. This module holds that shared start so the tools cannot drift apart on which
 * attachment "the PDF" means.
 */

export interface ResolvedAttachment {
  attachmentKey: string;
  parentKey?: string;
  filename?: string;
  title?: string;
  /** Attachment file size in bytes, when known (used to skip oversized PDF re-extraction). */
  size?: number;
  /** The attachment's declared MIME type, when Zotero recorded one. */
  contentType?: string;
}

/** Best-effort attachment file size from Zotero item metadata (links.enclosure.length). */
function fileSize(raw: any): number | undefined {
  const len = raw?.links?.enclosure?.length ?? raw?.data?.links?.enclosure?.length;
  return typeof len === 'number' && len > 0 ? len : undefined;
}

/**
 * Rank an item's attachments for reading: a PDF first, then an EPUB, then whatever else is
 * there. Both formats can be read locally, so an item whose only attachment is an EPUB is
 * not a dead end for text (it is one for pages, and the tool that wants pages says so).
 */
function scoreForText(att: any): number {
  const type = att?.contentType ?? '';
  const name: string = att?.filename ?? '';
  if (type === 'application/pdf' || /\.pdf$/i.test(name)) return 3;
  if (type === 'application/epub+zip' || /\.epub$/i.test(name)) return 2;
  return 1;
}

/**
 * The attachment `itemKey` names, or the best child attachment of the parent it names.
 * Returns `{ error }` rather than throwing, since the tools all have a better sentence to
 * write than the router's.
 */
export async function resolveAttachment(
  ctx: ToolContext,
  itemKey: string,
  library: LibraryRef | undefined,
): Promise<ResolvedAttachment | { error: string }> {
  const item = await ctx.router.getItem(itemKey, { library });
  const d = item?.data ?? item ?? {};
  if (d.itemType === 'attachment') {
    return {
      attachmentKey: itemKey,
      parentKey: d.parentItem,
      filename: d.filename,
      title: d.title,
      size: fileSize(item),
      contentType: d.contentType,
    };
  }
  const children = await ctx.router.getItemChildren(itemKey, { library });
  const atts = (children.data ?? []).filter(
    (c: any) => (c.data?.itemType ?? c.itemType) === 'attachment',
  );
  const chosen = atts
    .slice()
    .sort((a: any, b: any) => scoreForText(b.data ?? b) - scoreForText(a.data ?? a))[0];
  if (!chosen)
    return { error: `Item ${itemKey} has no attachment with full text. Attach a PDF in Zotero.` };
  const cd = chosen.data ?? chosen;
  return {
    attachmentKey: chosen.key ?? cd.key,
    parentKey: itemKey,
    filename: cd.filename,
    title: itemTitle(d),
    size: fileSize(chosen),
    contentType: cd.contentType,
  };
}

/**
 * How many of an item's attachments one text read will try before giving up. Each costs a
 * full-text lookup and possibly a download, Zotero rate-limits, and an item with more than
 * four readable attachments is rare enough that the fifth is not worth the calls.
 */
export const MAX_READ_CANDIDATES = 4;

/** One attachment the text reader may try, with what its link mode allows. */
export interface ReadCandidate extends ResolvedAttachment {
  /** Zotero's `linkMode`: imported_file, imported_url, linked_file or linked_url. */
  linkMode?: string;
  /**
   * Whether this server can read the file itself. False for a web link (there is no file)
   * and for a linked file on a hosted server (the file is on the user's own disk). Zotero's
   * index of the file may still hold its text: a linked file that Zotero desktop indexed
   * syncs that text like any other, so the index is always worth asking.
   */
  fileReadable: boolean;
}

export interface ReadCandidates {
  /** True when the key named an attachment, which is then the only candidate. */
  explicit: boolean;
  /** Attachments worth trying, best first; empty when the item has none. */
  candidates: ReadCandidate[];
  /** Child attachments left out because they are web links that store no file. */
  linkOnly: number;
  /** The parent item, when there is one. */
  parentKey?: string;
  /** The parent's title, when the parent record is already in hand. */
  title?: string;
  /**
   * The parent's abstract, when the parent record is already in hand (a parent key was
   * passed). An explicit attachment key leaves this undefined and the caller fetches the
   * parent only if it turns out to need the abstract.
   */
  abstract?: string;
}

/**
 * The format half of the ranking: a PDF has pages, an EPUB has chapters, an HTML snapshot
 * is a saved web page, and anything else is only worth trying because Zotero may have
 * indexed it.
 */
function textFormatScore(att: any): number {
  const type = att?.contentType ?? '';
  const name: string = att?.filename ?? '';
  if (type === 'application/pdf' || /\.pdf$/i.test(name)) return 4;
  if (type === 'application/epub+zip' || /\.epub$/i.test(name)) return 3;
  if (type === 'text/html' || type === 'application/xhtml+xml' || /\.x?html?$/i.test(name)) return 2;
  return 1;
}

/**
 * Whether the server can read this attachment's file, from its link mode alone. A missing
 * `linkMode` (a hand-built record) counts as stored, which is what most attachments are.
 */
function fileReadableHere(linkMode: string | undefined, remote: boolean): boolean {
  if (linkMode === 'linked_url') return false;
  if (linkMode === 'linked_file') return !remote;
  return true;
}

/**
 * The attachments `zotero_get_fulltext` should try for `itemKey`, best first.
 *
 * `resolveAttachment` picks one attachment by format alone, which is right for the tools
 * that need one file and say so when it is missing. A text read can do better, because it
 * has somewhere to go when the first choice fails: an item whose PDF sits on WebDAV often
 * also has a snapshot in Zotero storage. So this ranks every child attachment, by format
 * first (a linked PDF is still a better read than a stored snapshot when the server can
 * reach it), then stored before linked, and drops what can never be read: a web link
 * (`linked_url`) stores no file and Zotero never indexes one, and an embedded image belongs
 * to a note. A linked file stays in the list on a hosted server, ranked after the stored
 * ones, because its synced index text is still readable there even though its file is not.
 *
 * An attachment key is honoured exactly as given, whatever its link mode: the caller chose
 * it, and the reader explains what that attachment can and cannot give.
 */
export async function resolveReadCandidates(
  ctx: ToolContext,
  itemKey: string,
  library: LibraryRef | undefined,
): Promise<ReadCandidates> {
  const remote = Boolean(ctx.remoteCaller);
  const item = await ctx.router.getItem(itemKey, { library });
  const d = item?.data ?? item ?? {};
  if (d.itemType === 'attachment') {
    return {
      explicit: true,
      candidates: [
        {
          attachmentKey: itemKey,
          parentKey: d.parentItem,
          filename: d.filename,
          title: d.title,
          size: fileSize(item),
          contentType: d.contentType,
          linkMode: d.linkMode,
          fileReadable: fileReadableHere(d.linkMode, remote),
        },
      ],
      linkOnly: 0,
      parentKey: d.parentItem || undefined,
    };
  }
  const children = await ctx.router.getItemChildren(itemKey, { library });
  const atts = (children.data ?? []).filter((c: any) => (c.data?.itemType ?? c.itemType) === 'attachment');
  let linkOnly = 0;
  const ranked: Array<{ cand: ReadCandidate; format: number; linked: number }> = [];
  for (const child of atts) {
    const cd = child.data ?? child;
    if (cd.linkMode === 'linked_url') {
      linkOnly++;
      continue;
    }
    if (cd.linkMode === 'embedded_image') continue;
    ranked.push({
      cand: {
        attachmentKey: child.key ?? cd.key,
        parentKey: itemKey,
        filename: cd.filename,
        title: itemTitle(d),
        size: fileSize(child),
        contentType: cd.contentType,
        linkMode: cd.linkMode,
        fileReadable: fileReadableHere(cd.linkMode, remote),
      },
      format: textFormatScore(cd),
      linked: cd.linkMode === 'linked_file' ? 1 : 0,
    });
  }
  // A stable sort: attachments that tie keep Zotero's own order, as they always have.
  ranked.sort((a, b) => b.format - a.format || a.linked - b.linked);
  const abstract = typeof d.abstractNote === 'string' && d.abstractNote.trim() ? d.abstractNote.trim() : undefined;
  return {
    explicit: false,
    candidates: ranked.slice(0, MAX_READ_CANDIDATES).map((r) => r.cand),
    linkOnly,
    parentKey: itemKey,
    title: itemTitle(d),
    abstract,
  };
}

/**
 * An HTML snapshot, judged from its metadata or, when that says nothing, from the bytes:
 * a document that opens with a doctype or an `<html>` tag. Kept apart from `detectKind`,
 * whose three answers the other reading tools switch on.
 */
export function isHtmlAttachment(bytes: Uint8Array, contentType?: string, filename?: string): boolean {
  if (contentType === 'text/html' || contentType === 'application/xhtml+xml') return true;
  if (/\.x?html?$/i.test(filename ?? '')) return true;
  if (contentType && contentType !== 'application/octet-stream') return false;
  const head = new TextDecoder('utf-8').decode(bytes.subarray(0, 1024)).replace(/^\uFEFF/, '').trimStart();
  return /^<(?:!doctype\s+html|html[\s>])/i.test(head);
}

/** What an attachment's bytes turned out to be, which decides how they are read. */
export type FileKind = 'pdf' | 'epub' | 'unknown';

/** Whether an ASCII marker appears in these bytes (a magic-number scan, no decoding). */
function findAscii(bytes: Uint8Array, marker: string): boolean {
  const needle = [...marker].map((c) => c.charCodeAt(0));
  outer: for (let i = 0; i + needle.length <= bytes.length; i++) {
    for (let j = 0; j < needle.length; j++) if (bytes[i + j] !== needle[j]) continue outer;
    return true;
  }
  return false;
}

/**
 * The attachment's format, from the bytes themselves first and its recorded metadata
 * second. Zotero's `contentType` is often right and sometimes absent (and an EPUB fetched
 * from the web arrives as `application/octet-stream` often enough to matter), so the magic
 * number decides and the metadata only breaks ties.
 */
export function detectKind(bytes: Uint8Array, contentType?: string, filename?: string): FileKind {
  // A PDF header is allowed a little junk in front of it, and real files do use that licence.
  if (findAscii(bytes.subarray(0, 1024), '%PDF-')) return 'pdf';
  if (looksLikeZip(bytes)) return 'epub';
  if (contentType === 'application/pdf' || /\.pdf$/i.test(filename ?? '')) return 'pdf';
  if (contentType === 'application/epub+zip' || /\.epub$/i.test(filename ?? '')) return 'epub';
  return 'unknown';
}

export interface FetchedAttachmentBytes {
  bytes?: Uint8Array;
  source?: AttachmentByteSource;
  tooLarge?: boolean;
  reasons: string[];
  /** What the cloud said when it was asked; see LoadAttachmentBytesResult.cloud. */
  cloud?: 'missing' | 'failed' | 'no-key';
}

/**
 * Fetch the attachment's bytes for local reading, with the pre-read size guard applied.
 *
 * The guard is checked against the size Zotero recorded BEFORE any source is touched: a
 * transfer that only ends in a refusal is worth skipping, and on a small host parsing it
 * would be worse than skipping it (see DEFAULT_PRECISE_MAX_BYTES).
 */
export async function fetchAttachmentBytes(
  ctx: ToolContext,
  resolved: ResolvedAttachment,
  library: LibraryRef | undefined,
): Promise<FetchedAttachmentBytes> {
  if (resolved.size && resolved.size > DEFAULT_PRECISE_MAX_BYTES)
    return { tooLarge: true, reasons: [] };
  const loaded = await loadAttachmentBytes(ctx, {
    key: resolved.attachmentKey,
    library,
    filename: resolved.filename,
    maxBytes: DEFAULT_PRECISE_MAX_BYTES,
  });
  return {
    bytes: loaded.bytes,
    source: loaded.source,
    tooLarge: loaded.tooLarge,
    reasons: loaded.reasons,
    cloud: loaded.cloud,
  };
}

/** How the bytes were reached, in words, for the notice the caller reads. */
export const SOURCE_LABEL: Record<AttachmentByteSource, string> = {
  'local-api': 'the running Zotero desktop app',
  storage: "Zotero's local storage folder",
  cloud: 'Zotero cloud storage',
};
