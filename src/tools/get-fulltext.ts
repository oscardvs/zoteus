import { z } from 'zod';
import { join } from 'node:path';
import { attachmentIdentity, provenance } from './common-output.js';
import type { ToolContext, ToolDefinition, ToolHandlerResult } from '../registry/registry.js';
import { libraryArgs } from './common-args.js';
import { okLibraryContent, optionalLibrary, withFailureKind } from '../registry/registry.js';
import type { LibraryRef } from '../api/web-client.js';
import { rankPassages, approxPage, type Passage } from '../features/fulltext/passages.js';
import {
  extractPdfOutline,
  extractPdfPages,
  locatePage,
  pageAtOffset,
  parseLoosePageRange,
  pdfPagesToText,
  DEFAULT_PRECISE_MAX_BYTES,
  type OutlineEntry,
} from '../features/fulltext/pdf-pages.js';
import { extractEpubText, DEFAULT_EPUB_MAX_BYTES } from '../features/fulltext/epub.js';
import { extractHtmlSnapshotText } from '../features/fulltext/html-snapshot.js';
import type { AttachmentByteSource } from '../features/attachments/bytes.js';
import {
  detectKind,
  fetchAttachmentBytes,
  isHtmlAttachment,
  resolveReadCandidates,
  SOURCE_LABEL,
  type ReadCandidate,
} from '../features/attachments/resolve.js';
import { pdfjsUnavailableReason } from '../features/fulltext/pdfjs-loader.js';
import {
  describePages,
  LOCAL_IMAGE_PIXEL_LIMIT,
  SHARED_IMAGE_PIXEL_LIMIT,
} from '../features/fulltext/pdf-images.js';
import {
  describeScan,
  inspectScan,
  namePages,
  namePagesCapitalised,
  type ScanReport,
} from '../features/ocr/scan.js';
import { missingOcrHint, OCR_MODULE, resolveOcrModule } from '../features/ocr/engine.js';
import { ocrPageCap, ocrPdfPages, OCR_PAGE_TIMEOUT_MS, type OcrPagesResult } from '../features/ocr/ocr-pages.js';

function err(text: string): ToolHandlerResult {
  return { content: [{ type: 'text', text }], isError: true };
}

/** Cap on outline headings returned, so a densely bookmarked book cannot flood a response. */
const MAX_OUTLINE_ENTRIES = 500;

/** Where OCR language data is cached: `<data dir>/ocr`, beside the embedder's models. */
const OCR_CACHE_SUBDIR = 'ocr';

/**
 * The OCR knobs, read defensively. Every one has a default in src/config.ts, but a handler
 * is also called with contexts assembled by hand, and a missing knob must mean "off"
 * rather than a thrown TypeError halfway through reading somebody's PDF.
 */
function ocrConfig(ctx: ToolContext): {
  on: boolean;
  maxPages: number;
  langs: string;
  ocrPath?: string;
  cacheDir?: string;
} {
  const c = ctx.config as Partial<ToolContext['config']>;
  return {
    on: c.ocr === 'auto',
    maxPages: typeof c.ocrMaxPages === 'number' && c.ocrMaxPages > 0 ? c.ocrMaxPages : 8,
    langs: c.ocrLangs || 'eng',
    ocrPath: c.ocrPath,
    cacheDir: c.dataDir ? join(c.dataDir, OCR_CACHE_SUBDIR) : undefined,
  };
}

/** The two remedies that need no engine, offered in every no-text-layer answer. */
const ENGINE_FREE_REMEDIES =
  'zotero_pdf_images mode:"pages" renders the pages as pictures you can read right now, and running the file ' +
  'through an OCR tool outside Zotero (OCRmyPDF, Acrobat, ABBYY, or the Zotero OCR plugin) writes a real text ' +
  'layer into it, which Zotero then indexes and this tool returns like any other PDF.';

/**
 * What to say about OCR when the caller did not ask for it and the PDF turns out to have
 * no text layer. Four different states, four different remedies: the engine is ready, the
 * engine is switched on but not installed, it is switched off on a machine the caller owns,
 * or it is switched off on somebody else's server.
 */
function ocrOffer(ctx: ToolContext, report: ScanReport): string {
  const cfg = ocrConfig(ctx);
  const cap = ocrPageCap(cfg.maxPages);
  const pages = `${cap} page${cap === 1 ? '' : 's'} a call`;
  // A file with a text layer on some pages: OCR reads the others, and only the others.
  const partial = report.pagesWithText.length > 0;
  if (cfg.on && resolveOcrModule(cfg.ocrPath)) {
    return (
      `Zoteus can read ${partial ? 'the pages that have no text layer' : 'it'}: call again with ocr:true and ` +
      `it renders each ${partial ? 'of those pages' : 'page'} and recognises the text with ` +
      `${OCR_MODULE} (${pages}; \`page_range\` chooses which, and the result says which pages were read). ` +
      `OCR text is a machine reading of a picture and carries mistakes real text does not. Otherwise, ` +
      `${ENGINE_FREE_REMEDIES}`
    );
  }
  if (cfg.on) {
    return `OCR is switched on here but cannot run: ${missingOcrHint({ dist: ctx.config.dist, ocrPath: cfg.ocrPath })}`;
  }
  if (ctx.remoteCaller) {
    return (
      `OCR is switched off on this shared Zoteus and only its operator can turn it on (ZOTEUS_OCR=auto, with ` +
      `the engine installed on the server): recognising a page costs seconds of CPU on a machine every user ` +
      `shares. In the meantime, ${ENGINE_FREE_REMEDIES}`
    );
  }
  const scanNote =
    report.verdict === 'empty'
      ? ` This file holds no images at all, so OCR will only find something if its text was drawn as vector outlines rather than left blank.`
      : '';
  return (
    `Zoteus can read a scan with OCR, which is off until you switch it on, because the engine is a separate ` +
    `install: \`npm i ${OCR_MODULE}\`, then start Zoteus with ZOTEUS_OCR=auto and call again with ocr:true ` +
    `(${pages}).${scanNote} Otherwise, ${ENGINE_FREE_REMEDIES}`
  );
}

/** Why an `ocr:true` call could not even start. Distinct from a run that started and failed. */
function ocrRefusal(ctx: ToolContext): string {
  if (ctx.remoteCaller) {
    return (
      `OCR is switched off on this shared Zoteus and only its operator can turn it on (ZOTEUS_OCR=auto, with ` +
      `the engine installed on the server): recognising a page costs seconds of CPU on a machine every user ` +
      `shares. In the meantime, ${ENGINE_FREE_REMEDIES}`
    );
  }
  return (
    `\`ocr:true\` was asked for, and OCR is off on this Zoteus. Install the engine (\`npm i ${OCR_MODULE}\`, or ` +
    `point ZOTEUS_OCR_PATH at a directory that has it) and start Zoteus with ZOTEUS_OCR=auto, then call again. ` +
    `Nothing is installed or downloaded for you. In the meantime, ${ENGINE_FREE_REMEDIES}`
  );
}

/** Pixels as megapixels, for a sentence: 16777216 reads as 16.8. */
function megapixels(pixels: number): string {
  return (Math.round(pixels / 100_000) / 10).toFixed(1);
}

/**
 * Why pages that were rendered came back with no text at all.
 *
 * pdfjs REMOVES an image with more pixels than its decode ceiling and paints the page
 * white anyway (it says so on stderr and nowhere else), so a 600 dpi scan above the
 * ceiling OCRs to nothing at all. That is neither of the two causes this sentence used to
 * offer, and it is the one the reader can act on, so it is named whenever the file holds an
 * image big enough for it to be the explanation. `zotero_pdf_images` already says this for
 * the same condition; the OCR path was the one that did not.
 */
function unreadableCause(report: ScanReport | undefined, pixelLimit: number): string {
  const largest = report?.largestImagePixels ?? 0;
  if (largest > pixelLimit) {
    return (
      `this file holds a ${megapixels(largest)} megapixel image and this server decodes at most` +
      ` ${megapixels(pixelLimit)}, so the image was dropped and the page rendered as blank white paper.` +
      ` Only the operator can raise that ceiling; a lower-resolution copy of the file reads here as it is.`
    );
  }
  const maybeLimit =
    !largest && report && report.imageObjects > 0
      ? `, or an image above this server's ${megapixels(pixelLimit)} megapixel decode limit, which pdfjs` +
        ` removes and renders as a blank page`
      : '';
  return `blank pages, or a language ZOTEUS_OCR_LANGS does not name${maybeLimit}.`;
}

/**
 * What an OCR pass did, said plainly enough that nobody mistakes it for publisher text or
 * for something that got indexed.
 */
function ocrNotice(
  run: OcrPagesResult,
  maxPages: number,
  canWriteBack: boolean,
  scan: { report?: ScanReport; pixelLimit: number },
  /** Pages that carry a real text layer, when the file is a mixed one; none for a full scan. */
  textLayer: number[] = [],
): string {
  // Which pages are the publisher's text and which are a machine's reading of a picture is
  // the one distinction this notice exists to draw, so a mixed file lists both.
  const only = textLayer.length
    ? `. ${namePagesCapitalised(textLayer)} ${textLayer.length === 1 ? 'carries' : 'carry'} a text layer and ` +
      `${textLayer.length === 1 ? 'was' : 'were'} extracted directly from the PDF instead; no page outside ` +
      `those two lists has any text here.`
    : `, and only the pages listed have any text at all here.`;
  const parts: string[] = [];
  if (run.read.length) {
    parts.push(
      ` Pages ${describePages(run.read)} were read by OCR with ${run.engine} in ${(run.ms / 1000).toFixed(1)} s.` +
        ` OCR text is a machine reading of a picture of the page, not the publisher's text: it carries` +
        ` recognition mistakes${only}`,
    );
  }
  if (run.timedOut.length) {
    // A page the engine never answered for. It is not "recognised as no text": nothing was
    // recognised, the worker was stopped, and the pages behind it in this call were left.
    const page = run.timedOut[0]!;
    parts.push(
      ` Page ${page} was given up on: ${run.engine} had not finished recognising it after ` +
        `${Math.round(OCR_PAGE_TIMEOUT_MS / 1000)} s, so the engine was stopped and the pass ended there. ` +
        `A page that dense may read alone with page_range:"${page}", and zotero_pdf_images mode:"pages" ` +
        `renders it as a picture either way.`,
    );
  }
  if (run.deferred.length) {
    // The next call's span: the next `cap` deferred pages, which over a mixed file skips
    // the text-layer pages in between rather than counting them against the cap.
    const next = run.deferred[0]!;
    const last = run.deferred[Math.min(run.deferred.length, run.cap) - 1]!;
    const why = run.timedOut.length
      ? `the pass stopped when page ${run.timedOut[0]} timed out`
      : `OCR reads ${run.cap} page(s) a call${run.cap === maxPages ? ' (ZOTEUS_OCR_MAX_PAGES)' : ''}`;
    parts.push(` Pages ${describePages(run.deferred)} were not read: ${why}; call again with page_range:"${next}-${last}".`);
  }
  const blank = run.unreadable.filter((p) => !run.timedOut.includes(p));
  if (blank.length) {
    parts.push(
      ` Pages ${describePages(blank)} were rendered and recognised as no text at all: ` +
        unreadableCause(scan.report, scan.pixelLimit),
    );
  }
  if (run.capNotice) parts.push(` ${run.capNotice}`);
  // The one thing a reader will assume and that is not true: this did not make the scan
  // searchable. Nothing OCRed is stored, here or in the index.
  parts.push(
    ' This text is returned here and stored nowhere: it does not reach Zotero, and zotero_semantic_search' +
      ' cannot find it.',
  );
  if (canWriteBack) {
    parts.push(
      ' To keep it, hand it to zotero_fulltext action:"set", which writes it into the attachment\'s full' +
        ' text in your Zotero account (a real change to your library, and it needs a Zotero cloud key), then' +
        ' run zotero_index action:"update" so semantic search picks it up.',
    );
  }
  return parts.join('');
}

/**
 * The pages an OCR call should attempt: the asked-for span, else the front of the document.
 *
 * A span that lies wholly past the last page selects nothing, and "no page was asked for"
 * (which is what an empty selection means further down) would be a false answer to a caller
 * who asked for pages 50 to 60 of a 3-page file. The one fact that helps them is the page
 * count, so this says that instead. Clamping `from` would be worse still: it would silently
 * OCR page 3 for a caller who asked for neither.
 */
function ocrPageSelection(
  range: { from: number; to: number } | undefined,
  numPages: number,
): { pages: number[] } | { error: string } {
  const from = Math.max(1, range?.from ?? 1);
  if (from > numPages) {
    const span = range && range.from !== range.to ? `pages ${range.from}-${range.to} are` : `page ${from} is`;
    return {
      error:
        `OCR could not run: ${span} beyond the document, which has ${numPages} page${numPages === 1 ? '' : 's'}. ` +
        `Ask for a page_range inside it, or leave page_range out to read from page 1.`,
    };
  }
  const to = Math.min(range?.to ?? numPages, numPages);
  const pages: number[] = [];
  for (let p = from; p <= to; p++) pages.push(p);
  return { pages };
}

/**
 * Run OCR over a PDF's pages, or explain why it did not run. Returns one string per page of
 * the document, in page order, which is the same shape `extractPdfPages` returns: that is
 * what lets the chunker, `locatePage` and `page_range` treat OCR text like any other.
 */
async function readByOcr(
  ctx: ToolContext,
  bytes: Uint8Array,
  selection: { pages: number[] } | { error: string },
  report: ScanReport,
  textLayer: number[] = [],
): Promise<{ pages: string[]; read: number[]; notice: string } | { error: string; code: string }> {
  // Each refusal carries the failure code it is logged under (see withFailureKind), so the
  // operator can tell a span past the end from OCR being off from OCR breaking.
  if ('error' in selection) return { error: selection.error, code: 'page_range_beyond_end' };
  const cfg = ocrConfig(ctx);
  if (!cfg.on) return { error: ocrRefusal(ctx), code: 'ocr_off' };
  // The same decode ceiling the image tool applies, for the same reason: a 600 dpi scan
  // is exactly the file an OCR user brings, and it does not decode on a shared server.
  const pixelLimit = ctx.remoteCaller ? SHARED_IMAGE_PIXEL_LIMIT : LOCAL_IMAGE_PIXEL_LIMIT;
  const run = await ocrPdfPages(bytes, {
    pages: selection.pages,
    langs: cfg.langs,
    maxPages: cfg.maxPages,
    ocrPath: cfg.ocrPath,
    cacheDir: cfg.cacheDir,
    maxImagePixels: pixelLimit,
  });
  if (!run.ok) {
    if (run.reason === 'unavailable') return { error: `OCR could not run: ${run.message}`, code: 'ocr_unavailable' };
    return { error: `OCR could not run: ${run.message}.`, code: 'ocr_failed' };
  }
  return {
    pages: run.pages,
    read: run.read,
    notice: ocrNotice(run, cfg.maxPages, !ctx.config.readOnly, { report, pixelLimit }, textLayer),
  };
}

/** What reading a PDF whose text layer covers only some of its pages produced. */
interface MixedReading {
  /** One string per page: the text layer where a page has one, OCR text where OCR read it, '' elsewhere. */
  pages: string[];
  /** Pages OCR read; empty when it did not run, and then `pages` is the text layer alone. */
  ocrRead: number[];
  /** Pages that carry a text layer. */
  textLayer: number[];
  /** What the file is, and what OCR did or why it did not, as one appendable notice. */
  notice: string;
}

/**
 * A PDF with a text layer on some pages and none on the rest.
 *
 * That is what a scan looks like once its cover page was OCR'd, once a "Scanned by"
 * stamp or a watermark was laid over it, or once a few junk glyphs crept into one page;
 * and it used to count as a text PDF: `ocr:true` was silently ignored, and the answer
 * called N mostly-empty pages a direct extraction. Now the pages that lack a text layer
 * are named, and with `ocr:true` they, and only they, are the pages OCR reads, merged
 * with the text layer of the rest. The per-call page cap applies to the OCR'd pages alone,
 * and `page_range` narrows which of them are attempted.
 *
 * Without `ocr:true`, or when OCR was asked for and cannot run, the text layer is still
 * returned: unlike a scan with no text at all, there is something to return, and the
 * notice says which pages it does not cover and why.
 */
async function readMixedScan(
  ctx: ToolContext,
  bytes: Uint8Array,
  extracted: string[],
  range: { from: number; to: number } | undefined,
  wantOcr: boolean,
): Promise<MixedReading> {
  const report = inspectScan(bytes, extracted);
  const textLayer = report.pagesWithText;
  const finding = describeScan(report);
  const asIs = (notice: string): MixedReading => ({ pages: extracted, ocrRead: [], textLayer, notice });
  if (!wantOcr) return asIs(` ${finding} ${ocrOffer(ctx, report)}`);
  const selection = ocrPageSelection(range, extracted.length);
  if ('error' in selection) return asIs(` ${finding} ${selection.error}`);
  const candidates = selection.pages.filter((p) => !extracted[p - 1]!.trim());
  if (!candidates.length) {
    const span = range ? `every page in page_range ${range.from}-${range.to} carries a text layer` : 'no page lacks a text layer';
    return asIs(` ${finding} \`ocr:true\` read nothing: ${span}, and OCR reads only the pages that do not.`);
  }
  const run = await readByOcr(ctx, bytes, { pages: candidates }, report, textLayer);
  if ('error' in run) return asIs(` ${finding} ${run.error}`);
  const pages = extracted.map((text, i) => (text.trim() ? text : (run.pages[i] ?? '')));
  return { pages, ocrRead: run.read, textLayer, notice: ` ${finding}${run.notice}` };
}

/** Where a reading's text came from; `pdf+ocr` is a text layer on some pages and OCR on the rest. */
type FulltextSource = 'zotero' | 'pdf' | 'epub' | 'html' | 'ocr' | 'pdf+ocr';

/**
 * Why there is no full text to return. Each is a fact about the item or its file, not a
 * fault in Zoteus or in Zotero, and that is why each is answered as a result rather than as
 * an error: an error tells a client (and OpenAI's analytics, which counted one call in ten
 * of these as a failure) that the tool broke, when it answered the question exactly.
 */
const UNAVAILABLE_REASONS = [
  'no_attachment',
  'link_only',
  'no_cloud_copy',
  'no_text_layer',
  'too_large',
  'unsupported_format',
] as const;
type UnavailableReason = (typeof UNAVAILABLE_REASONS)[number];

/** `max_chars` and `max_passages`: the range each is clamped into, and its default. */
const MAX_CHARS_BOUNDS = { min: 500, max: 100_000, fallback: 12_000 } as const;
const MAX_PASSAGES_BOUNDS = { min: 1, max: 20, fallback: 5 } as const;

/**
 * A size argument brought into its range instead of refused. A model that asks for 200
 * characters or 50 passages wants "few" or "many", and answering with the nearest value the
 * tool allows serves that; refusing cost a round trip and was counted as a tool failure.
 */
function clampArg(
  name: string,
  value: unknown,
  bounds: { min: number; max: number; fallback: number },
): { value: number; note: string } {
  if (typeof value !== 'number' || !Number.isFinite(value)) return { value: bounds.fallback, note: '' };
  const used = Math.min(bounds.max, Math.max(bounds.min, Math.round(value)));
  return {
    value: used,
    note: used === value ? '' : ` ${name} ${value} is outside ${bounds.min} to ${bounds.max}, so ${used} was used.`,
  };
}

/** The text one attachment yielded, with everything the three reading modes need about it. */
interface Reading {
  indexed: boolean;
  /** Zotero's full-text record, when the text came from its index. */
  ft?: any;
  content: string;
  totalChars: number;
  totalPages?: number;
  pages: string[] | null;
  /**
   * True when `content` is literally `pdfPagesToText(pages)`, which makes a passage's
   * page a pure function of its character offset. False when the text came from Zotero's
   * index and the pages from a separate re-extraction: those offsets do not line up, so
   * the page has to be searched for instead.
   */
  pagesAreContent: boolean;
  fulltextSource: FulltextSource;
  fileSource?: AttachmentByteSource;
  sourceNotice: string;
  /** Pages OCR read, when it ran; the only pages whose text is a machine reading of a picture. */
  ocrPages?: number[];
  /** Pages with a real text layer in a `pdf+ocr` reading; every page, otherwise. */
  textLayerPages?: number[];
}

/** An attachment that gave no text: a fact about it, or a failure. */
type Miss =
  | { kind: 'unavailable'; reason: UnavailableReason; detail: string; nextStep: string; short: string }
  /**
   * `fallThrough` says whether the next attachment is still worth trying. A damaged file
   * is: the item's snapshot may read fine. A throttled or failing API is not (more calls
   * are what it is asking us not to make), and neither is a refused `ocr:true` (the caller
   * asked for OCR of this file, not for some other file's text).
   */
  | { kind: 'error'; code: string; text: string; short: string; fallThrough: boolean };

/** What trying one attachment came to. */
type Outcome = { kind: 'text'; reading: Reading } | Miss;

/** The answer-not-error half of `Miss`. */
type Unavailable = Extract<Miss, { kind: 'unavailable' }>;

/** " (paper.pdf)" after an attachment key, when it has a file name. */
function named(c: { filename?: string }): string {
  return c.filename ? ` (${c.filename})` : '';
}

/** Whether OCR would run here if asked: switched on and the engine installed. */
function ocrReady(ctx: ToolContext): boolean {
  const cfg = ocrConfig(ctx);
  return cfg.on && Boolean(resolveOcrModule(cfg.ocrPath));
}

/** A remedy only a hosted caller has: a local client already reads the user's own disk. */
function orUpload(remote: boolean, local: string): string {
  return remote ? ', or upload the PDF in this chat.' : local;
}

function noAttachment(itemKey: string, remote: boolean): Unavailable {
  return {
    kind: 'unavailable',
    reason: 'no_attachment',
    short: 'it has no attachment',
    detail: `Item ${itemKey} has no file attached, so there is no full text to read.`,
    nextStep:
      'Attach the PDF to the item in Zotero (Find Available PDF, or drag the file onto the item)' +
      (remote ? ' and let it sync to Zotero storage' : '') +
      orUpload(remote, ', then call again.'),
  };
}

function linkOnly(subject: string, remote: boolean): Unavailable {
  return {
    kind: 'unavailable',
    reason: 'link_only',
    short: 'it is a web link with no file',
    detail: `${subject}: a link points at a page on the web and stores no file, so there is nothing to read.`,
    nextStep:
      'Save the PDF or a snapshot of the page into Zotero (open the link and save it with the Zotero Connector, ' +
      'or use Find Available PDF)' +
      (remote ? ' and let it sync' : '') +
      orUpload(remote, ', then call again.'),
  };
}

/**
 * The file exists in the library but no source here can produce it, which is the commonest
 * outcome on a hosted Zoteus: a remote server reads files only from Zotero's cloud storage,
 * so a library that syncs files through WebDAV, or keeps them as linked files, has none
 * for it. The cloud's own answer for that is a 404, whose generic wording ("the key may be
 * wrong") sent readers after a key that was right; this says what is actually the case.
 */
function noCloudCopy(
  cand: ReadCandidate,
  remote: boolean,
  file?: { reasons: string[]; cloud?: 'missing' | 'failed' | 'no-key' },
): Unavailable {
  const att = `attachment ${cand.attachmentKey}${named(cand)}`;
  if (remote) {
    const where =
      cand.linkMode === 'linked_file'
        ? `The file for ${att} is a linked file: it lives on your own computer, outside Zotero's cloud storage, `
        : `The file for ${att} is not in Zotero's cloud storage (it syncs through WebDAV, is a linked file, or has not finished syncing), `;
    return {
      kind: 'unavailable',
      reason: 'no_cloud_copy',
      short: "its file is not in Zotero's cloud storage",
      detail:
        `${where}and a remote server such as this one can only read files that are in Zotero's cloud storage. ` +
        `Zotero has not indexed and synced its text either.`,
      nextStep:
        'Upload the PDF in this chat, or have Zotero sync files through Zotero storage (Settings, Sync, File Syncing). ' +
        'Opening the file once in Zotero desktop also works when "Sync full-text content" is on: Zotero indexes it and ' +
        'syncs the text, which this tool then reads.',
    };
  }
  // The cloud's reason is the last one recorded (it is the last source tried). When it was
  // a 404 its wording blames the key, so it is replaced by what a 404 means here.
  const reasons = file?.reasons.slice() ?? [];
  if (file?.cloud === 'missing' && reasons.length) {
    reasons[reasons.length - 1] = "Zotero's cloud storage holds no copy of it";
  }
  return {
    kind: 'unavailable',
    reason: 'no_cloud_copy',
    short: 'its file could not be found here or in Zotero cloud storage',
    detail:
      `The file for ${att} could not be found` +
      (reasons.length ? `: ${reasons.join('; ')}.` : '.') +
      ' Zotero has not indexed its text either.',
    nextStep:
      'Check in Zotero that the file opens (a linked file may have moved, or a WebDAV file may not have downloaded ' +
      'yet); opening it once also has Zotero index it, and this tool reads that text.',
  };
}

function tooLarge(cand: ReadCandidate, remote: boolean): Unavailable {
  const maxMb = Math.round(DEFAULT_PRECISE_MAX_BYTES / (1024 * 1024));
  return {
    kind: 'unavailable',
    reason: 'too_large',
    short: `its file is over the ${maxMb} MB limit and Zotero has not indexed it`,
    detail:
      `The file for attachment ${cand.attachmentKey}${named(cand)} is larger than the ${maxMb} MB limit for reading a ` +
      `file on the fly here, and Zotero has not indexed its text.`,
    nextStep: remote
      ? 'Open the file once in Zotero desktop so Zotero indexes it and syncs the text, which this tool then returns, or upload the PDF in this chat.'
      : 'Open the file once in Zotero so Zotero indexes it, then call again.',
  };
}

function unsupportedFormat(cand: ReadCandidate, what: string, remote: boolean): Unavailable {
  return {
    kind: 'unavailable',
    reason: 'unsupported_format',
    short: 'Zoteus cannot read its format',
    detail:
      `Attachment ${cand.attachmentKey}${named(cand)} is ${what}, which Zoteus cannot read as text (it reads PDFs, ` +
      `EPUBs and HTML snapshots), and Zotero has not indexed it.`,
    nextStep: 'Attach a PDF of the item in Zotero' + (remote ? ' and let it sync' : '') + orUpload(remote, ', then call again.'),
  };
}

/** Whether the attachment's metadata says it has no fixed pages: an EPUB or a web page. */
function pagelessFormat(cand: ReadCandidate): 'epub' | 'html' | undefined {
  const type = cand.contentType ?? '';
  const name = cand.filename ?? '';
  if (type === 'application/epub+zip' || /\.epub$/i.test(name)) return 'epub';
  if (type === 'text/html' || type === 'application/xhtml+xml' || /\.x?html?$/i.test(name)) return 'html';
  return undefined;
}

/** The sentence that says where unindexed text came from, for every fallback reading. */
function fallbackNotice(source: FulltextSource, fileSource: AttachmentByteSource | undefined, extra: string): string {
  const how =
    source === 'ocr'
      ? 'read off the PDF by OCR'
      : source === 'pdf+ocr'
        ? 'extracted directly from the PDF where a page has a text layer and read off the page by OCR where it has none'
        : source === 'html'
          ? 'extracted directly from the HTML snapshot'
          : `extracted directly from the ${source === 'epub' ? 'EPUB' : 'PDF'}`;
  return (
    ` Zotero had no indexed full text for this attachment; the text was ${how}` +
    (fileSource ? ` (read from ${SOURCE_LABEL[fileSource]})` : '') +
    `.` +
    extra
  );
}

/**
 * Try one attachment: Zotero's index first, then (unless `fallback:false`) the file itself.
 * Returns its text, or why there is none, and never throws for anything but a fault in
 * reaching Zotero, which the registry reports like any other.
 */
async function readCandidate(
  ctx: ToolContext,
  cand: ReadCandidate,
  library: LibraryRef | undefined,
  opts: { fallback: boolean; ocr: boolean; range?: { from: number; to: number } },
): Promise<Outcome> {
  const remote = Boolean(ctx.remoteCaller);
  const key = cand.attachmentKey;
  // A web link is never indexed and has no file: there is nothing to ask anybody for.
  if (cand.linkMode === 'linked_url') return linkOnly(`Attachment ${key} is a web link`, remote);

  // Routed, not cloud-only: Zotero 7+ serves /fulltext locally, so a running desktop app
  // answers this without a cloud key (and for items that never synced).
  const ft = await ctx.router.getFullText(key, { library });
  if (ft && typeof ft.content === 'string' && ft.content.length) {
    return {
      kind: 'text',
      reading: {
        indexed: true,
        ft,
        content: ft.content,
        totalChars: typeof ft.totalChars === 'number' && ft.totalChars > 0 ? ft.totalChars : ft.content.length,
        totalPages: typeof ft.totalPages === 'number' ? ft.totalPages : undefined,
        pages: null,
        pagesAreContent: false,
        fulltextSource: 'zotero',
        sourceNotice: '',
      },
    };
  }
  if (!opts.fallback) {
    return {
      kind: 'error',
      code: 'not_indexed',
      short: 'Zotero has not indexed it',
      fallThrough: true,
      text:
        `No extracted full text for attachment ${key}. Zotero has not indexed it yet ` +
        `(open it once in Zotero to index it, or retry with fallback enabled to parse the file directly).`,
    };
  }

  // --- local extraction fallback: read the attachment file and extract text from it ---
  const noText = `No extracted full text for attachment ${key} (Zotero has not indexed it)`;
  // A linked file on a hosted server: the file is on the user's disk, so asking the cloud
  // for it only spends a request to be told so.
  if (!cand.fileReadable) return noCloudCopy(cand, remote);
  const file = await fetchAttachmentBytes(ctx, cand, library);
  if (file.tooLarge) return tooLarge(cand, remote);
  if (!file.bytes) {
    // A refusal that is not "no such file" (throttling, a server error, a timeout, a key
    // without file access) is a failure to reach the file, not a fact about it.
    if (file.cloud === 'failed') {
      return {
        kind: 'error',
        code: 'file_unreachable',
        short: 'the file could not be fetched',
        fallThrough: false,
        text:
          `${noText}, and the attachment file could not be read or downloaded either ` +
          `(${file.reasons.join('; ') || 'no source could produce the file'}).`,
      };
    }
    return noCloudCopy(cand, remote, file);
  }

  const kind = detectKind(file.bytes, cand.contentType, cand.filename);
  if (kind !== 'pdf' && isHtmlAttachment(file.bytes, cand.contentType, cand.filename)) {
    const text = extractHtmlSnapshotText(file.bytes, { mainFile: cand.filename });
    if (!text) return unsupportedFormat(cand, 'an HTML snapshot with no readable text in it', remote);
    return {
      kind: 'text',
      reading: {
        indexed: false,
        content: text,
        totalChars: text.length,
        pages: null,
        pagesAreContent: false,
        fulltextSource: 'html',
        fileSource: file.source,
        sourceNotice: fallbackNotice(
          'html',
          file.source,
          ' An HTML snapshot is a saved web page with no fixed pages, so no page numbers are given.',
        ),
      },
    };
  }

  const reading = (r: Omit<Reading, 'indexed' | 'fileSource' | 'totalChars'>): Outcome => ({
    kind: 'text',
    reading: { ...r, indexed: false, totalChars: r.content.length, fileSource: file.source },
  });
  const extracted = kind === 'epub' ? null : await extractPdfPages(file.bytes);
  const someText = Boolean(extracted?.some((p) => p.trim()));
  const someEmpty = Boolean(extracted?.some((p) => !p.trim()));
  if (extracted && someText && !someEmpty) {
    return reading({
      pages: extracted,
      content: pdfPagesToText(extracted),
      totalPages: extracted.length,
      pagesAreContent: true,
      fulltextSource: 'pdf',
      sourceNotice: fallbackNotice('pdf', file.source, ''),
    });
  }
  if (extracted && someText) {
    // A text layer on some pages and none on the rest. This used to be the branch
    // above, with `ocr:true` ignored and the empty pages presented as extracted.
    const mixed = await readMixedScan(ctx, file.bytes, extracted, opts.range, opts.ocr);
    const source: FulltextSource = mixed.ocrRead.length ? 'pdf+ocr' : 'pdf';
    return reading({
      pages: mixed.pages,
      content: pdfPagesToText(mixed.pages),
      totalPages: mixed.pages.length,
      pagesAreContent: true,
      fulltextSource: source,
      ocrPages: mixed.ocrRead.length ? mixed.ocrRead : undefined,
      textLayerPages: mixed.ocrRead.length ? mixed.textLayer : undefined,
      sourceNotice: fallbackNotice(source, file.source, mixed.notice),
    });
  }
  if (extracted) {
    // The PDF opened and holds no text. That is a scan, a file whose text was drawn as
    // outlines, or an empty one, and those have different remedies; saying "scanned or
    // corrupt" and stopping was the old answer to all three at once.
    const report = inspectScan(file.bytes, extracted);
    if (!opts.ocr) {
      return {
        kind: 'unavailable',
        reason: 'no_text_layer',
        short: 'it is a scan with no text layer',
        detail: `${noText}. ${describeScan(report)} ${ocrOffer(ctx, report)}`,
        nextStep: ocrReady(ctx)
          ? 'Call again with ocr:true to read it by OCR, or render the pages with zotero_pdf_images mode:"pages" and read them as pictures.'
          : 'Render the pages with zotero_pdf_images mode:"pages" and read them as pictures, or give the file a text layer with an OCR tool and attach it again.',
      };
    }
    const run = await readByOcr(ctx, file.bytes, ocrPageSelection(opts.range, extracted.length), report);
    if ('error' in run) {
      return {
        kind: 'error',
        code: run.code,
        short: 'OCR could not read it',
        fallThrough: false,
        text: `${noText}. ${describeScan(report)} ${run.error}`,
      };
    }
    return reading({
      pages: run.pages,
      content: pdfPagesToText(run.pages),
      totalPages: run.pages.length,
      pagesAreContent: true,
      fulltextSource: 'ocr',
      ocrPages: run.read,
      sourceNotice: fallbackNotice('ocr', file.source, run.notice),
    });
  }
  // Not a readable PDF: an EPUB is a zip of XHTML, which Zoteus unpacks itself.
  const epub = kind === 'pdf' ? null : extractEpubText(file.bytes, { maxBytes: DEFAULT_EPUB_MAX_BYTES });
  if (epub) {
    return reading({
      pages: null,
      content: epub.text,
      pagesAreContent: false,
      fulltextSource: 'epub',
      sourceNotice: fallbackNotice('epub', file.source, ''),
    });
  }
  if (kind === 'pdf') {
    // A file that says it is a PDF and does not parse: damaged, or a parser that could not
    // load here. Still an error, because the second is a fault in this server that the
    // operator needs to see, and the two cannot be told apart from here.
    return {
      kind: 'error',
      code: 'parse_failed',
      short: 'the file could not be parsed',
      fallThrough: true,
      text:
        `${noText}, and the file could not be parsed at all (not a readable PDF or EPUB, ` +
        `or ${pdfjsUnavailableReason()}). Open the file once in Zotero to have it indexed, then retry.`,
    };
  }
  const what =
    kind === 'epub'
      ? 'a zip archive that is not a readable EPUB'
      : cand.contentType
        ? `a ${cand.contentType} file`
        : 'neither a PDF, an EPUB nor a web page';
  return unsupportedFormat(cand, what, remote);
}

/** The parent's abstract, fetched only when an attachment key was passed and it is needed. */
async function parentAbstract(
  ctx: ToolContext,
  parentKey: string | undefined,
  library: LibraryRef | undefined,
): Promise<string | undefined> {
  if (!parentKey) return undefined;
  try {
    const parent = await ctx.router.getItem(parentKey, { library });
    const note = (parent?.data ?? parent)?.abstractNote;
    return typeof note === 'string' && note.trim() ? note.trim() : undefined;
  } catch {
    // The abstract is a consolation, not the answer: failing to fetch it must not turn
    // "there is no full text" into an error.
    return undefined;
  }
}

/** The attachments tried, as a sentence and as rows, when there was more than one. */
function triedReport(tried: Array<{ cand: ReadCandidate; miss: Miss }>): {
  sentence: string;
  rows?: Array<{ attachmentKey: string; filename?: string; outcome: string }>;
} {
  if (tried.length < 2) return { sentence: '' };
  return {
    sentence:
      ` Tried ${tried.length} attachments: ` +
      tried.map((t) => `${t.cand.attachmentKey}${named(t.cand)}, ${t.miss.short}`).join('; ') +
      '.',
    rows: tried.map((t) => ({
      attachmentKey: t.cand.attachmentKey,
      filename: t.cand.filename,
      outcome: t.miss.kind === 'unavailable' ? t.miss.reason : t.miss.code,
    })),
  };
}

/**
 * "There is no full text", said as a result: what the reason is, what would fix it, and the
 * abstract when the item has one, labelled so it can never pass for the paper's body.
 */
function unavailableResult(
  itemKey: string,
  miss: Unavailable,
  opts: {
    attachment?: ReadCandidate;
    title?: string;
    abstract?: string;
    tried?: Array<{ cand: ReadCandidate; miss: Miss }>;
  },
): ToolHandlerResult {
  const a = opts.attachment;
  const tried = triedReport(opts.tried ?? []);
  const abstractSentence = opts.abstract
    ? ` The item's abstract is returned in \`abstract\` instead (fulltextSource "abstract"). It is the abstract only, ` +
      `not the full text: do not quote it as the body of the work, and it has no page to cite.`
    : ' The item has no abstract to offer instead.';
  return okLibraryContent(
    {
      item_key: itemKey,
      attachmentKey: a?.attachmentKey,
      parentKey: a?.parentKey,
      filename: a?.filename,
      title: a?.title ?? opts.title,
      mode: 'unavailable',
      available: false,
      reason: miss.reason,
      nextStep: miss.nextStep,
      fulltextSource: opts.abstract ? 'abstract' : undefined,
      abstract: opts.abstract,
      attachmentsTried: tried.rows,
      notice: (miss.detail + tried.sentence).trim(),
    },
    `No full text for ${itemKey} (${miss.reason}): ${miss.detail} ${miss.nextStep}${abstractSentence}${tried.sentence}`,
  );
}

const getFulltext: ToolDefinition = {
  name: 'zotero_get_fulltext',
  title: 'Get attachment full text / passages / outline (read-only)',
  description:
    "Retrieve an item's PDF, EPUB or HTML-snapshot text for grounding. Pass a parent `item_key` (its best readable attachment is chosen automatically: a PDF first, then an EPUB, then a saved web page, stored files before linked ones; web links are skipped because they store no file, and when one attachment yields no text the next is tried) or an attachment key (read exactly as named). With `query`, returns the top relevant passages with locators (char offsets, nearest section, and a page); with `page_range` (3, \"3\", \"3-7\", \"pp. 3-7\" or \"3 to 7\"), returns just those pages, re-extracted from the PDF so the span is exact; with `outline:true`, returns the PDF's table of contents with page numbers (the cheapest way to decide which pages to read next); with none of them, returns a truncated head. `max_chars` and `max_passages` outside their ranges are clamped, and the answer says so. Text comes from Zotero's full-text index when available; when the attachment is NOT indexed yet, the file itself is read and parsed on the fly (`fallback`, on by default; set `fallback:false` to disable), so a PDF added minutes ago still returns text (marked fulltextSource:\"pdf\", \"epub\" or \"html\", with fileSource saying where the bytes came from). The file is read from the running Zotero desktop app, else straight out of the local Zotero storage folder, else downloaded from Zotero cloud storage; a hosted Zoteus can read only that last one, so a WebDAV or linked file is out of its reach unless Zotero has indexed and synced its text. Page numbers are exact whenever the PDF was parsed, and otherwise an estimate (pageApprox) unless `precise_pages:true`; an EPUB or an HTML snapshot has no pages. When there is no full text to read, that is an answer, not an error: mode \"unavailable\" with available:false, a `reason` (no_attachment, link_only, no_cloud_copy, no_text_layer, too_large or unsupported_format), a `nextStep`, and the item's abstract in `abstract` when it has one (fulltextSource \"abstract\"); that is the abstract, not the full text, so never quote it as the body or give it a page. Read-only; the indexed text is served by the running Zotero desktop app when there is one, otherwise by the cloud Web API. Use this to cite a claim with a page after finding an item via zotero_search_items / zotero_semantic_search. A PDF with no text layer is reported as what it is, with its page count and what would read it, and one whose text layer covers only some pages says which pages lack one; `ocr:true` reads the pages that have no text layer by rendering them and recognising the text (a few a call), but only where the operator enabled OCR and installed the engine, and that text is a machine reading of a picture, never saved and never indexed. Text is all this returns: for a figure, a table, an equation or a scanned page with no text layer, zotero_pdf_images renders the page (or extracts the embedded figures) as images you can look at.",
  inputSchema: {
    item_key: z.string().describe('Parent item key or attachment key.'),
    query: z.string().optional().describe('Return top passages relevant to this query.'),
    page_range: z
      .union([z.string(), z.number()])
      .optional()
      .describe('One page or a span, 1-based and inclusive: 3, "3", "3-7", "pp. 3-7" or "3 to 7". PDFs only.'),
    outline: z
      .boolean()
      .optional()
      .describe("Return the PDF's table of contents (heading, page, nesting level) instead of text."),
    max_passages: z
      .number()
      .optional()
      .describe('Max passages, 1 to 20 (default 5); a value outside that range is clamped to it.'),
    max_chars: z
      .number()
      .optional()
      .describe(
        'Best-effort cap on total returned text, 500 to 100000 (default 12000; a value outside that range is clamped to it); a single passage is never split, so one passage may slightly exceed it.',
      ),
    precise_pages: z
      .boolean()
      .optional()
      .describe('Re-extract the PDF for exact page numbers (already the default with `page_range`).'),
    fallback: z
      .boolean()
      .optional()
      .describe(
        'When Zotero has no indexed full text for the attachment, read the file itself and extract it directly (default true).',
      ),
    ocr: z
      .boolean()
      .optional()
      .describe(
        'For a scanned PDF with no text layer, or one whose text layer covers only some pages: render the pages that have no text layer and read them by OCR (default false); pages that have a text layer are never OCR\'d. Only works when this Zoteus was started with OCR enabled and the engine installed; the answer says exactly what to do when it was not. Reads a few pages a call (`page_range` chooses which), and the text it returns is a machine reading of a picture, so it carries mistakes and is not saved or indexed anywhere.',
      ),
    ...libraryArgs,
  },
  outputSchema: z
    .object({
      ...attachmentIdentity,
      // Overridden here only: an "unavailable" answer for an item with no attachment has no
      // key to give. The shared shape stays required for zotero_pdf_images, which never
      // answers without one.
      attachmentKey: z
        .string()
        .optional()
        .describe(
          'The 8-character attachment key the text came from. Absent only in an "unavailable" answer for an item with no attachment to try.',
        ),
      mode: z
        .string()
        .describe(
          'Which reading this is: "passages", "page_range", "document", "outline", or "unavailable" (there is no full text to read; `reason` says why).',
        ),
      available: z
        .boolean()
        .optional()
        .describe('false when mode is "unavailable": no full text could be read. Absent otherwise.'),
      reason: z
        .enum(UNAVAILABLE_REASONS)
        .optional()
        .describe(
          'mode "unavailable": why. no_attachment (no file attached), link_only (only web links, which store no file), no_cloud_copy (the file is not where this server can read it: on a hosted server, not in Zotero cloud storage), no_text_layer (a scan), too_large (over the on-the-fly limit and not indexed), unsupported_format (not a PDF, EPUB or web page).',
        ),
      nextStep: z.string().optional().describe('mode "unavailable": what would make the full text readable, in one sentence.'),
      abstract: z
        .string()
        .optional()
        .describe(
          'mode "unavailable": the item\'s abstract, when it has one. It is the abstract, NOT the full text: never quote it as the body of the work or give it a page.',
        ),
      attachmentsTried: z
        .array(
          z
            .object({
              attachmentKey: z.string().describe('The attachment tried.'),
              filename: z.string().optional().describe('Its file name.'),
              outcome: z.string().describe('Why it gave no text: an unavailable reason or a failure code.'),
            })
            .passthrough(),
        )
        .optional()
        .describe('mode "unavailable": every attachment tried, when there was more than one.'),
      fulltextSource: z
        .string()
        .optional()
        .describe(
          'Where the text came from: "zotero" (its index), "pdf", "epub" or "html" (the file itself), "ocr" (every page read by OCR), "pdf+ocr" (a text layer on some pages, OCR on the rest; `ocrPages` says which), or "abstract" (mode "unavailable": only the abstract, in `abstract`).',
        ),
      ocrPages: z
        .array(z.number())
        .optional()
        .describe(
          'Pages OCR read, when `ocr:true` ran: their text is a machine reading of a rendered picture, never the publisher\'s. Every other page with text carries a real text layer.',
        ),
      fileSource: z.string().optional().describe('Where the file was read from: the desktop app, local Zotero storage, or cloud storage.'),
      pageSource: z
        .string()
        .optional()
        .describe('How page numbers were arrived at: "exact" from re-extraction, "approximate" for an estimate, or "none" for an EPUB or web page, which has no pages.'),
      totalChars: z.number().optional().describe('Characters the document holds.'),
      totalPages: z.number().optional().describe('Pages the document holds.'),
      indexedChars: z.number().optional().describe('Characters Zotero had indexed.'),
      indexedPages: z.number().optional().describe('Pages Zotero had indexed.'),
      passages: z
        .array(
          z
            .object({
              text: z.string().describe('The passage itself.'),
              charStart: z.number().describe('Character offset where it starts in the document text.'),
              charEnd: z.number().describe('Character offset where it ends.'),
              score: z.number().describe('Relevance to `query`; higher is better.'),
              page: z
                .number()
                .optional()
                .describe('Exact 1-based page: the page this passage was cut from, or the one whose text carries it.'),
              pageApprox: z
                .number()
                .optional()
                .describe(
                  'Proportional 1-based page estimate, present only when the exact page could not be established. Never returned beside `page`.',
                ),
              section: z.string().optional().describe('Nearest heading above the passage, when one was found.'),
            })
            .passthrough(),
        )
        .optional()
        .describe('mode "passages": the best-matching passages for `query`, in rank order.'),
      text: z.string().optional().describe('mode "page_range" or "document": the text itself.'),
      page_range: z.string().optional().describe('The span returned, echoed back as "3" or "3-7".'),
      outline: z
        .array(
          z
            .object({
              title: z.string().describe('Heading text.'),
              page: z.number().optional().describe('1-based page it points at, when the destination resolved.'),
              level: z.number().describe('Nesting depth: 0 for a top-level heading.'),
            })
            .passthrough(),
        )
        .optional()
        .describe("mode \"outline\": the PDF's own table of contents."),
      entries: z.number().optional().describe('How many outline headings are listed.'),
      truncated: z.boolean().optional().describe('True when max_chars (or the outline cap) left something out.'),
      omittedChars: z.number().optional().describe('Characters left out by that cap.'),
      notice: z.string().optional().describe('What was degraded, estimated, clamped or left out, in one sentence.'),
      provenance,
    })
    .passthrough(),
  annotations: { readOnlyHint: true, destructiveHint: false, openWorldHint: true },
  handler: async (args, ctx) => {
    const library: LibraryRef | undefined = optionalLibrary(args, ctx);
    const remote = Boolean(ctx.remoteCaller);

    // The arguments are settled before a single request is made. A malformed page_range
    // used to be noticed only after the file had been downloaded and parsed, which spent a
    // transfer and a parse on a call that could only fail.
    const rawRange: unknown = args.page_range;
    const noRange = rawRange === undefined || rawRange === null || (typeof rawRange === 'string' && !rawRange.trim());
    const range = noRange ? undefined : parseLoosePageRange(rawRange as string | number);
    if (!noRange && !range) {
      return withFailureKind(
        err(
          `\`page_range\` ${JSON.stringify(String(rawRange).slice(0, 60))} is not a page span. Pass one page or a ` +
            `span of pages, 1-based and inclusive: 3, "3", "3-7", "pp. 3-7" or "3 to 7".`,
        ),
        'bad_page_range',
      );
    }
    const rangeLabel = range ? (range.from === range.to ? `${range.from}` : `${range.from}-${range.to}`) : undefined;
    const chars = clampArg('max_chars', args.max_chars, MAX_CHARS_BOUNDS);
    const passagesCap = clampArg('max_passages', args.max_passages, MAX_PASSAGES_BOUNDS);
    const maxChars = chars.value;
    const clampNotice = chars.note + passagesCap.note;

    const found = await resolveReadCandidates(ctx, args.item_key, library);
    // The abstract is in hand when a parent key was passed; for an attachment key it costs
    // one more read, made only when the answer turns out to need it.
    const abstractOf = async (): Promise<string | undefined> =>
      found.abstract ?? (found.explicit ? parentAbstract(ctx, found.parentKey, library) : undefined);
    if (!found.candidates.length) {
      const miss = found.linkOnly
        ? linkOnly(
            `Item ${args.item_key}'s only ${found.linkOnly === 1 ? 'attachment is a web link' : `attachments are ${found.linkOnly} web links`}`,
            remote,
          )
        : noAttachment(args.item_key, remote);
      return unavailableResult(args.item_key, miss, {
        title: found.title,
        abstract: await abstractOf(),
      });
    }

    const maxMb = Math.round(DEFAULT_PRECISE_MAX_BYTES / (1024 * 1024));
    const linkedReason = 'it is a linked file on your own computer, which a remote server cannot read';

    // --- outline mode: the document's own table of contents, read from the file ---
    if (args.outline) {
      // The first attachment whose file this server can reach; an outline is read from
      // the file and nowhere else.
      const target = found.candidates.find((c) => c.fileReadable) ?? found.candidates[0]!;
      const identity = {
        item_key: args.item_key,
        attachmentKey: target.attachmentKey,
        parentKey: target.parentKey,
        filename: target.filename,
        title: target.title,
      };
      if (target.linkMode === 'linked_url') {
        const miss = linkOnly(`Attachment ${target.attachmentKey} is a web link`, remote);
        return unavailableResult(args.item_key, miss, {
          attachment: target,
          abstract: await abstractOf(),
        });
      }
      if (!target.fileReadable) {
        return withFailureKind(
          err(`The outline of ${target.attachmentKey} was not read: ${linkedReason}.`),
          'outline_no_file',
        );
      }
      const file = await fetchAttachmentBytes(ctx, target, library);
      if (file.tooLarge) {
        return withFailureKind(
          err(
            `The outline of ${target.attachmentKey} was not read: the file is larger than the ${maxMb} MB limit for on-the-fly parsing.`,
          ),
          'outline_too_large',
        );
      }
      if (!file.bytes) {
        return withFailureKind(
          err(
            `The PDF for attachment ${target.attachmentKey} could not be read, so it has no outline to report ` +
              `(${file.reasons.join('; ') || 'no source could produce the file'}). It may be a linked file with no stored copy.`,
          ),
          'outline_no_file',
        );
      }
      const kind = detectKind(file.bytes, target.contentType, target.filename);
      if (kind !== 'pdf') {
        return withFailureKind(
          err(
            `Outlines are read from PDFs; attachment ${target.attachmentKey} is ${kind === 'epub' ? 'an EPUB' : 'not a PDF'}. ` +
              `Call zotero_get_fulltext without \`outline\` to read its text.`,
          ),
          'outline_not_pdf',
        );
      }
      const outline = await extractPdfOutline(file.bytes);
      if (!outline) {
        return withFailureKind(
          err(`The outline of ${target.attachmentKey} could not be read (corrupt PDF, or ${pdfjsUnavailableReason()}).`),
          'outline_unreadable',
        );
      }
      const truncated = outline.length > MAX_OUTLINE_ENTRIES;
      const entries: OutlineEntry[] = truncated ? outline.slice(0, MAX_OUTLINE_ENTRIES) : outline;
      const notice = !entries.length
        ? 'This PDF carries no embedded table of contents. Use `query` to find passages, or `page_range` to read pages.'
        : truncated
          ? `Only the first ${MAX_OUTLINE_ENTRIES} of ${outline.length} headings are listed.`
          : undefined;
      return okLibraryContent(
        {
          ...identity,
          mode: 'outline',
          fileSource: file.source,
          outline: entries,
          entries: entries.length,
          truncated,
          notice,
        },
        `${entries.length} outline heading(s) in ${args.item_key}` +
          (file.source ? ` (read from ${SOURCE_LABEL[file.source]}).` : '.') +
          (notice ? ` ${notice}` : ''),
      );
    }

    // --- choose the attachment: the first, in rank order, that yields text ---
    const tried: Array<{ cand: ReadCandidate; miss: Miss }> = [];
    let chosen: ReadCandidate | undefined;
    let reading: Reading | undefined;
    for (const cand of found.candidates) {
      const outcome = await readCandidate(ctx, cand, library, {
        fallback: args.fallback !== false,
        ocr: Boolean(args.ocr),
        range,
      });
      if (outcome.kind === 'text') {
        chosen = cand;
        reading = outcome.reading;
        break;
      }
      tried.push({ cand, miss: outcome });
      if (outcome.kind === 'error' && !outcome.fallThrough) break;
    }
    if (!chosen || !reading) {
      // Nothing yielded text. A hard failure that stopped the search is what the caller
      // must hear, since the attachments after it were never tried; otherwise the best-
      // ranked attachment's answer is the one that matters, with the rest listed beside it.
      const last = tried[tried.length - 1]!;
      const report = last.miss.kind === 'error' && !last.miss.fallThrough ? last : tried[0]!;
      if (report.miss.kind === 'error') {
        return withFailureKind(err(report.miss.text + triedReport(tried).sentence), report.miss.code);
      }
      return unavailableResult(args.item_key, report.miss, {
        attachment: report.cand,
        abstract: await abstractOf(),
        tried,
      });
    }

    const resolved = chosen;
    const identity = {
      item_key: args.item_key,
      attachmentKey: resolved.attachmentKey,
      parentKey: resolved.parentKey,
      filename: resolved.filename,
      title: resolved.title,
    };
    // Said whenever the text is not from the first-choice attachment, so nobody quotes a
    // web snapshot believing it is the PDF.
    const pickNotice = tried.length
      ? ` ${tried
          .map((t) => `Attachment ${t.cand.attachmentKey}${named(t.cand)} gave no text (${t.miss.short})`)
          .join('; ')}, so this text is from attachment ${resolved.attachmentKey}${named(resolved)}.`
      : '';
    const leadNotice = pickNotice + clampNotice;

    const { indexed, ft } = reading;
    let { content, totalChars, totalPages, pages, pagesAreContent, fulltextSource, fileSource, sourceNotice, ocrPages } =
      reading;
    let textLayer = reading.textLayerPages;
    /** An EPUB or a web page: no fixed pages, so nothing to re-extract and nothing to estimate. */
    const pageless: 'epub' | 'html' | undefined =
      fulltextSource === 'epub' || fulltextSource === 'html'
        ? fulltextSource
        : fulltextSource === 'zotero'
          ? pagelessFormat(resolved)
          : undefined;

    // Optionally pull exact pages once (shared by passages / page_range). When the text
    // came from the local fallback we already hold the exact pages.
    //
    // `page_range` asks for specific pages, and slicing indexed text proportionally answers
    // a different question ("roughly this share of the characters"), so a page range
    // re-extracts by default. `precise_pages:false` opts back out. `ocr:true` implies it
    // too: asking for OCR is asking for the file itself to be read.
    const wantsExact = args.precise_pages ?? Boolean(range || args.ocr);
    let tooLarge = false;
    // Which half failed is known right here, so the notice below names it instead of
    // offering the reader both and letting them guess.
    let hadBytes = false;
    let byteReasons: string[] = [];
    /** Replaces the degrade notice when the PDF parsed and simply holds no text. */
    let blankNotice = '';
    if (!pages && wantsExact && !pageless) {
      if (!resolved.fileReadable) {
        byteReasons = [linkedReason];
      } else {
        const file = await fetchAttachmentBytes(ctx, resolved, library);
        if (file.tooLarge) tooLarge = true;
        else if (file.bytes) {
          hadBytes = true;
          // extractPdfPages self-guards on byte size too (catches unknown-size attachments).
          pages = await extractPdfPages(file.bytes);
          if (!pages && file.bytes.byteLength > DEFAULT_PRECISE_MAX_BYTES) tooLarge = true;
          // Zotero's index can hold a handful of junk characters for a scan, which is enough
          // to keep the fallback above from ever running: the item counts as indexed. So the
          // no-text-layer answer, and OCR, have to be available here as well.
          if (pages && !pages.some((p) => p.trim())) {
            const report = inspectScan(file.bytes, pages);
            const run = args.ocr
              ? await readByOcr(ctx, file.bytes, ocrPageSelection(range, pages.length), report)
              : { error: ocrOffer(ctx, report), code: 'no_text_layer' };
            if ('error' in run) {
              // Pages that are all empty are not exact pages: every locate would miss and
              // every passage would silently fall back to an estimate under a label saying
              // "exact". Drop them and say what the file is instead.
              pages = null;
              blankNotice = ` Exact pages unavailable. ${describeScan(report)} ${run.error}`;
            } else {
              // The text comes with the pages, deliberately. Matching passages chunked from
              // Zotero's text against OCR'd pages would report a wrong page as an exact one.
              pages = run.pages;
              content = pdfPagesToText(run.pages);
              totalChars = content.length;
              totalPages = run.pages.length;
              pagesAreContent = true;
              fulltextSource = 'ocr';
              ocrPages = run.read;
              sourceNotice =
                ` Zotero's indexed text for this attachment held no readable text, so the PDF was read off the ` +
                `page by OCR instead` +
                (file.source ? ` (read from ${SOURCE_LABEL[file.source]})` : '') +
                `.` +
                run.notice;
            }
          } else if (pages && pages.some((p) => !p.trim())) {
            // A text layer on some pages and none on the rest: Zotero's index, which comes
            // from the text layer, cannot cover the others. Without `ocr:true` the exact pages
            // stand and the notice names the pages they cannot locate anything on; with it,
            // the text comes with the pages, for the same reason as above.
            const mixed = await readMixedScan(ctx, file.bytes, pages, range, Boolean(args.ocr));
            if (mixed.ocrRead.length) {
              pages = mixed.pages;
              content = pdfPagesToText(mixed.pages);
              totalChars = content.length;
              totalPages = mixed.pages.length;
              pagesAreContent = true;
              fulltextSource = 'pdf+ocr';
              ocrPages = mixed.ocrRead;
              textLayer = mixed.textLayer;
              sourceNotice =
                ` Zotero's indexed text for this attachment comes from its text layer, which some pages lack, ` +
                `so the text was re-read from the PDF: extracted directly where a page has a text layer and read ` +
                `off the page by OCR where it has none` +
                (file.source ? ` (read from ${SOURCE_LABEL[file.source]})` : '') +
                `.` +
                mixed.notice;
            } else {
              sourceNotice = mixed.notice;
            }
          }
          if (pages) fileSource = file.source;
        } else byteReasons = file.reasons;
      }
    }
    const exact = Boolean(pages && pages.length);
    const pageSource = pageless ? 'none' : exact ? 'exact' : 'approximate';
    const degradeNotice = blankNotice
      ? blankNotice
      : indexed && wantsExact && !exact && !pageless
        ? tooLarge
          ? ` Exact pages skipped: this PDF exceeds the ${maxMb} MB re-extraction limit on this instance; pageApprox is an estimate.`
          : hadBytes
            ? ` Exact pages unavailable: the PDF was read but not parsed (${pdfjsUnavailableReason()}); pageApprox is an estimate.`
            : ` Exact pages unavailable: the PDF bytes could not be read (${byteReasons.join('; ') || 'no source could produce the file'}); pageApprox is an estimate.`
        : '';

    const base = {
      ...identity,
      fulltextSource,
      fileSource,
      totalChars,
      totalPages,
      indexedChars: indexed ? ft.indexedChars : undefined,
      indexedPages: indexed ? ft.indexedPages : undefined,
      ocrPages,
    };
    if (exact && fileSource) base.fileSource = fileSource;

    // --- passages mode ---
    if (args.query) {
      const ranked: Passage[] = await rankPassages({
        content,
        query: args.query,
        maxPassages: passagesCap.value,
        totalChars,
        totalPages,
        embed: ctx.search.hasEmbedder ? (texts, kind) => ctx.search.embed(texts, kind) : undefined,
      });
      let used = 0;
      let truncated = false;
      const passages: Passage[] = [];
      for (const p of ranked) {
        if (used + p.text.length > maxChars && passages.length) {
          truncated = true;
          break;
        }
        if (exact) {
          // Two different questions, and the cheap one is also the exact one. When the text
          // IS these pages joined, the offset says the page outright. When it came from
          // Zotero's index instead, the offsets belong to a different string and the page
          // has to be searched for, with the proportional estimate breaking a tie.
          const estimate = approxPage(p.charStart, totalChars, totalPages);
          const pg = pagesAreContent
            ? pageAtOffset(pages!, p.charStart)
            : locatePage(pages!, p.text, { near: estimate });
          if (pg) {
            p.page = pg;
            // One passage, one page number: a proportional estimate beside an exact page is
            // at best redundant and, over OCR text that covers only the pages the cap read,
            // hundreds of pages wrong.
            delete p.pageApprox;
          } else if (pagesAreContent) {
            // The offset is outside the joined text, which should not happen. An estimate
            // over pages that may hold no characters at all would be fiction, so say nothing.
            delete p.pageApprox;
          } else {
            p.pageApprox = estimate;
          }
        }
        passages.push(p);
        used += p.text.length;
      }
      const summary =
        `${passages.length} passage(s) for "${args.query}" in ${args.item_key}` +
        (totalPages ? ` (${pageSource} pages).` : '.') +
        (truncated ? ' Some lower-ranked passages omitted (max_chars).' : '') +
        leadNotice +
        sourceNotice +
        degradeNotice;
      return okLibraryContent(
        {
          ...base,
          mode: 'passages',
          pageSource,
          passages,
          truncated,
          notice: (leadNotice + sourceNotice + degradeNotice).trim() || undefined,
        },
        summary,
      );
    }

    // --- page_range mode ---
    if (range && rangeLabel) {
      const r = range;
      let slice: string;
      let pagelessNotice = '';
      if (exact && pages) {
        slice = pages.slice(r.from - 1, r.to).join('\n\n');
      } else if (pageless) {
        // An EPUB reflows, which is why Zotero cites it by location rather than page, and a
        // web page never had pages at all. Saying so beats returning a made-up span.
        slice = content;
        pagelessNotice =
          ` ${pageless === 'epub' ? 'An EPUB' : 'An HTML snapshot'} has no fixed pages, so \`page_range\` does ` +
          `not apply; the document head is returned instead.`;
      } else if (totalPages) {
        const s = Math.floor(((r.from - 1) / totalPages) * totalChars);
        const e = Math.ceil((r.to / totalPages) * totalChars);
        slice = content.slice(Math.max(0, s), Math.min(content.length, e));
      } else {
        slice = content;
      }
      const truncated = slice.length > maxChars;
      const text = truncated ? slice.slice(0, maxChars) : slice;
      const emptyNotice =
        !text && totalPages ? ` Pages ${rangeLabel} appear to be beyond the document (~${totalPages} pages).` : '';
      const notes = leadNotice + sourceNotice + degradeNotice + pagelessNotice + emptyNotice;
      return okLibraryContent(
        {
          ...base,
          mode: 'page_range',
          pageSource,
          page_range: rangeLabel,
          text,
          truncated,
          omittedChars: truncated ? slice.length - maxChars : 0,
          notice: notes.trim() || undefined,
        },
        `Text for pages ${rangeLabel} of ${args.item_key} (${pageSource}).` + (truncated ? ' Truncated (max_chars).' : '') + notes,
      );
    }

    // --- document mode ---
    const truncated = content.length > maxChars;
    const text = truncated ? content.slice(0, maxChars) : content;
    const truncNotice = truncated
      ? ` Truncated to ${maxChars} of ${content.length} chars: pass query (for relevant passages), page_range, or a larger max_chars.`
      : '';
    const notice = (leadNotice + sourceNotice + truncNotice).trim() || undefined;
    // OCR text is not "extracted from the PDF directly": that is what this tool says for a
    // real text layer, and a reader who is told it about a machine reading of a picture has
    // been told the one thing this feature exists to prevent. The other two modes append
    // the source notice to their summary as well, so this one does too: the caveat belongs
    // in the sentence a reader sees first, not only in the JSON beneath it.
    const textOrigin =
      fulltextSource === 'zotero'
        ? 'from the Zotero full-text index'
        : fulltextSource === 'ocr'
          ? "read off the page by OCR, not the publisher's text"
          : fulltextSource === 'pdf+ocr'
            ? `${namePages(textLayer ?? [])} extracted from the PDF directly, ${namePages(ocrPages ?? [])} ` +
              "read off the page by OCR, not the publisher's text"
            : fulltextSource === 'html'
              ? 'extracted from the HTML snapshot directly'
              : `extracted from the ${fulltextSource === 'epub' ? 'EPUB' : 'PDF'} directly`;
    return okLibraryContent(
      {
        ...base,
        mode: 'document',
        pageSource,
        text,
        truncated,
        omittedChars: truncated ? content.length - maxChars : 0,
        notice,
      },
      `Full text of ${args.item_key}: ${content.length} chars${truncated ? `, returned first ${maxChars}` : ''} ` +
        `(${textOrigin}).` +
        leadNotice +
        sourceNotice,
    );
  },
};

export default getFulltext;
