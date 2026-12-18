import { callerRoot } from './caller-root.js';
import { z } from 'zod';
import { writeTarget } from './common-output.js';
import { resolveCallerPath, CallerPathError } from '../lib/caller-path.js';
import type { ToolContext, ToolDefinition, ToolHandlerResult } from '../registry/registry.js';
import type { LibraryRef } from '../api/web-client.js';
import { STORAGE_SETTINGS_URL } from '../api/errors.js';
import { libraryArgs } from './common-args.js';
import {
  ok,
  desktopTakesWrites,
  isLocalWritesUnavailable,
  requireCloud,
  resolveLibrary,
  withFailureKind,
} from '../registry/registry.js';
import {
  AttachmentDownloadError,
  AttachmentUploadError,
  bareFilename,
  downloadAttachment,
  filenameFromUrl,
  readAttachmentSource,
  resolveContentType,
  storeCloudAttachment,
  storeLocalAttachment,
  withExtensionFor,
} from '../features/attachments/store.js';
import { detectKind } from '../features/attachments/resolve.js';
import { OpenAlexError, type OaAnswer, type OaPdf } from '../features/scholar/openalex.js';
import { existingPdfAttachment, itemDoi } from '../features/oa/discover.js';
import {
  MAX_OA_PDF_BYTES,
  OaFetchError,
  fetchOaPdf,
  type EgressFailure,
  type EgressWording,
} from '../features/oa/fetch.js';
import { oaAttachmentTitle, oaQualifier, versionCaveat } from '../features/oa/provenance.js';

/**
 * A refusal, tagged with its cause (see `withFailureKind`). The kind is required here, not
 * optional, so no refusal this tool returns can reach the usage log as a bare `tool_error`:
 * an operator reading why attaches fail needs to tell a bad argument from a full quota.
 */
function err(kind: string, text: string): ToolHandlerResult {
  return withFailureKind({ content: [{ type: 'text', text }], isError: true }, kind);
}

/**
 * What a call ended as. `attached` is the only one that stored anything; every other value
 * is an ordinary answer about the library or the open web, returned as a result, not an
 * error.
 *
 * They used to be errors, and that was wrong in two ways. Run over a reading list,
 * `find_oa` answers "this item already has its PDF" or "there is no free copy" for most
 * items, and a client that counts `isError` as failure (ChatGPT's plugin analytics does)
 * reported the tool broken on 40% of calls when it was answering correctly. And a model
 * that is told "error" tends to retry or apologise, where the right move is to hand the
 * user the link the result carries.
 */
const OUTCOMES = [
  'attached',
  'already_has_pdf',
  'no_doi',
  'no_oa_record',
  'no_oa_copy',
  'oa_no_pdf_link',
  'oa_download_blocked',
] as const;
type Outcome = (typeof OUTCOMES)[number];

/** A call that attached nothing for an ordinary reason: a result, with the outcome named. */
function nothingAttached(
  outcome: Exclude<Outcome, 'attached'>,
  parent: string,
  summary: string,
  extra: Record<string, unknown> = {},
): ToolHandlerResult {
  return ok({ outcome, parent, ...extra }, summary);
}

type Caller = Pick<ToolContext, 'remoteCaller'>;

/**
 * How a PDF gets in by hand, in terms this deployment can honour.
 *
 * On a remote server (hosted Zoteus, any chat client) `path` names the SERVER's disk, so
 * advising it there sent the model round a loop it could not leave: ChatGPT would pass
 * `/mnt/data/x.pdf`, its own sandbox, and be refused again. There the ways in are an upload
 * (`file`) and a direct link to the PDF itself (`url`).
 */
function byHand(ctx: Caller): string {
  return ctx.remoteCaller
    ? 'the user can upload the PDF in the chat and it can be attached as `file`, or a direct https link to the PDF itself can be passed as `url`'
    : 'attach the PDF with `url` (a direct link to the PDF itself) or `path` (a file on this machine)';
}

/** The next step once the user has a link Zoteus itself could not use. */
function handOver(ctx: Caller): string {
  return ctx.remoteCaller
    ? 'Give the user that link: they can download the PDF in a browser and upload it in the chat, and it can then be attached as `file`.'
    : 'Give the user that link, or download the PDF in a browser and attach it with `path`.';
}

/** A DOI as a bare file name: 10.1038/nature14539 -> 10.1038-nature14539. */
function doiSlug(doi: string): string {
  return doi.replace(/[^A-Za-z0-9.]+/g, '-').replace(/^-+|-+$/g, '') || 'open-access';
}

type Source = { bytes: Uint8Array; filename: string; contentType: string };

/** The open-access block of the result, with the version caveat spelled out when there is one. */
function oaBlock(oa: OaPdf): Record<string, unknown> {
  const caveat = versionCaveat(oa.version);
  return { ...oa, ...(caveat ? { versionCaveat: caveat } : {}) };
}

/**
 * Download refusals that mean the host never answered at all. Those stay errors: the tool
 * genuinely failed, and a retry can succeed. Every other refusal is the host (or Zoteus's own
 * egress rules) answering no, which no retry changes and which the user can get round with
 * the link in hand, so it is an `oa_download_blocked` outcome instead.
 */
const TRANSIENT: ReadonlySet<EgressFailure> = new Set(['unresolvable', 'unreachable', 'timeout', 'stalled']);

/** What stopped an open-access download, as the clause after "but". */
function blockedClause(e: OaFetchError): { by: string; clause: string } {
  if (e.reason === 'http_status' && e.status) {
    // 401 and 403 are a bot wall far more often than a real permission question on a link a
    // repository advertises as free; 429 is the same wall saying "not so fast".
    return [401, 403, 429].includes(e.status)
      ? { by: `http_${e.status}`, clause: `its host refused the download (HTTP ${e.status}), which usually means it blocks automated downloads` }
      : { by: `http_${e.status}`, clause: `its host answered HTTP ${e.status} instead of the file` };
  }
  switch (e.reason) {
    case 'too_large':
      return { by: 'too_large', clause: `it is larger than the ${Math.round(MAX_OA_PDF_BYTES / (1024 * 1024))} MB Zoteus downloads automatically` };
    case 'not_https':
      return { by: 'not_https', clause: 'it is served over plain http, and Zoteus only downloads over https' };
    case 'private_address':
      return { by: 'private_address', clause: 'its host is not a public address, so Zoteus will not fetch it (the link needs checking)' };
    case 'too_many_redirects':
      return { by: 'too_many_redirects', clause: 'the link redirected too many times without arriving at a file' };
    case 'no_location':
      return { by: 'no_location', clause: 'its host redirected without saying where to' };
    default:
      return { by: e.reason ?? 'refused', clause: 'it is not a link Zoteus will fetch' };
  }
}

/**
 * The `find_oa` half: the parent item's DOI, OpenAlex's open-access answer, and bytes that
 * have been checked to actually be a PDF. Either that, or the finished result saying why not.
 *
 * Every answer here leaves the library byte-for-byte unchanged, and each is a different
 * fact kept deliberately apart. An item with no DOI is not a paywalled paper; an OpenAlex
 * outage is not evidence that no free copy exists; a work that is open access with only a
 * landing page is not a closed one; an HTML sign-in page served as `application/pdf` is not
 * a PDF. A tool that collapses those into "not found" teaches its caller that "not found"
 * means "does not exist", which is the failure this whole path is written against.
 *
 * Which of them are errors follows the same line: only the ones where something failed (the
 * provider, the network) are. The rest are answers, returned with an `outcome`.
 */
async function discoverOaPdf(
  args: { parent: string; filename?: string },
  ctx: ToolContext,
  lib: LibraryRef,
  item: unknown,
): Promise<{ oa: OaPdf; source: Source } | { result: ToolHandlerResult }> {
  const parent = args.parent;
  const doi = itemDoi(item);
  if (!doi) {
    return {
      result: nothingAttached(
        'no_doi',
        parent,
        `Nothing was attached: item ${parent} records no DOI, and the open-access lookup has nothing else to search by. ` +
          `To attach a PDF anyway, ${byHand(ctx)}; or put the DOI on the item first (for item types with no DOI field, a \`DOI: 10.…\` line in Extra counts) and call find_oa again.`,
      ),
    };
  }
  // Asked before OpenAlex is, because the cheapest request is the one never made and a
  // second copy of a file the user already has is worse than no answer. It is also the
  // state the user was after, so it is reported as that, with the key to read it by.
  const existing = await existingPdfAttachment(ctx, parent, lib);
  if (existing) {
    return {
      result: nothingAttached(
        'already_has_pdf',
        parent,
        `Nothing was attached: item ${parent} already has a PDF (attachment ${existing}), so nothing was downloaded. ` +
          `Read it with zotero_get_fulltext. To replace it, delete that attachment first; to add a second file on purpose, pass \`${ctx.remoteCaller ? 'file' : 'path'}\` or \`url\`.`,
        { attachment: existing, doi },
      ),
    };
  }

  let answer: OaAnswer;
  try {
    answer = await ctx.scholar.openAccess(doi);
  } catch (e) {
    if (e instanceof OpenAlexError) {
      if (e.status === 404) {
        return {
          result: nothingAttached(
            'no_oa_record',
            parent,
            `Nothing was attached: OpenAlex has no record of DOI ${doi}, so it cannot say whether an open-access copy exists. ` +
              `Check the DOI on the item; to attach a PDF anyway, ${byHand(ctx)}.`,
            { doi },
          ),
        };
      }
      return {
        result: err(
          'openalex_unavailable',
          `OpenAlex could not answer for DOI ${doi} (HTTP ${e.status}). That is the provider failing, not evidence that there is no open-access copy: ` +
            `retry shortly; to attach a PDF meanwhile, ${byHand(ctx)}.`,
        ),
      };
    }
    throw e;
  }

  const oa = answer.pdf;
  if (!oa) {
    if (answer.isOa) {
      // OpenAlex says a free copy exists and names where to read it, but no file. Telling the
      // user it is paywalled would be false; the page is the answer, so it is handed over.
      // The DOI resolver stands in when OpenAlex names no page at all.
      const landingPage = answer.landing?.url ?? `https://doi.org/${doi}`;
      const via = answer.landing?.source ? ` via ${answer.landing.source}` : '';
      return {
        result: nothingAttached(
          'oa_no_pdf_link',
          parent,
          `Nothing was attached: OpenAlex reports DOI ${doi} as open access${via}, but names only a web page for it, not a PDF file: ${landingPage}. ` +
            `Give the user that link to read it there. If the page offers a PDF, ${ctx.remoteCaller ? 'the user can download it and upload it in the chat to attach it as `file`, or its direct https link can be passed as `url`' : 'its direct link can be passed as `url`'}.`,
          { doi, landingPage },
        ),
      };
    }
    return {
      result: nothingAttached(
        'no_oa_copy',
        parent,
        `Nothing was attached: OpenAlex reports no open-access copy of DOI ${doi}, and Zoteus has no way past a paywall. ` +
          `The user can get the PDF through their library or institution; then ${byHand(ctx)}.`,
        { doi },
      ),
    };
  }

  const blocked = (by: string, clause: string, extra: Record<string, unknown> = {}) => ({
    result: nothingAttached(
      'oa_download_blocked',
      parent,
      `Nothing was attached: an open-access PDF of DOI ${doi} exists at ${oa.url} (${oaQualifier(oa)}), but ${clause}. ${handOver(ctx)}`,
      { doi, oaUrl: oa.url, blockedBy: by, oa: oaBlock(oa), ...extra },
    ),
  });

  // The operator's egress control. Discovery still reports what it found, because knowing
  // the link exists is useful even where fetching it from an arbitrary host is not allowed.
  if (!ctx.config.oaFetch) {
    return blocked(
      'oa_fetch_disabled',
      'ZOTEUS_OA_FETCH is off on this deployment, so Zoteus did not download it (set ZOTEUS_OA_FETCH=true to allow the download)',
    );
  }

  let fetched: Awaited<ReturnType<typeof fetchOaPdf>>;
  try {
    fetched = await fetchOaPdf(ctx, oa.url);
  } catch (e) {
    if (!(e instanceof OaFetchError)) throw e;
    if (e.reason && TRANSIENT.has(e.reason)) return { result: err('oa_download_failed', e.message) };
    const { by, clause } = blockedClause(e);
    return blocked(by, clause, e.status ? { httpStatus: e.status } : {});
  }
  // The bytes decide, and only the bytes: `detectKind` is called with no content type and no
  // file name, so nothing but a real `%PDF-` header can answer "pdf". A paywall interstitial
  // served as application/pdf is exactly what this catches, and it is caught here, before
  // any item is created.
  if (detectKind(fetched.bytes) !== 'pdf') {
    return blocked(
      'not_a_pdf',
      `what ${fetched.url} served is not a PDF (${fetched.bytes.length} bytes, sent as ${fetched.servedType ?? 'no content type'}, no PDF header), which is usually a sign-in or "verify you are human" page`,
    );
  }
  const name = bareFilename(args.filename ?? filenameFromUrl(oa.url, doiSlug(doi)), doiSlug(doi));
  return {
    oa,
    // Typed from the bytes, not from the header: the header has just been shown to be
    // unreliable, and these bytes have been shown to be a PDF.
    source: { bytes: fetched.bytes, filename: withExtensionFor(name, 'application/pdf'), contentType: 'application/pdf' },
  };
}

/** A file the chat client uploaded, as it passes one to a tool argument it was told takes files. */
interface UploadedFile {
  download_url: string;
  file_id: string;
  mime_type?: string;
  file_name?: string;
}

/**
 * The sentences for fetching an uploaded file from the temporary link the chat client
 * handed over. Never the link itself: it is a signed, short-lived URL that is nobody's
 * business in a transcript, and it says nothing the user would recognise.
 */
const UPLOAD_WORDING: EgressWording = {
  notUrl: () => 'The uploaded file\'s `download_url` is not a usable URL, so nothing was downloaded; pass the `file` object exactly as the chat provided it.',
  notHttps: (_raw, scheme) =>
    `The uploaded file's \`download_url\` is ${scheme}, not https, so nothing was downloaded; pass the \`file\` object exactly as the chat provided it, not a path or sandbox link.`,
  credentials: () => 'The uploaded file\'s `download_url` carries credentials, which Zoteus does not send, so nothing was downloaded.',
  privateAddress: (_raw, host) =>
    `The uploaded file's \`download_url\` points at a non-public address (${host}), so nothing was downloaded; pass the \`file\` object exactly as the chat provided it.`,
  unresolvable: (_raw, host) => `The host of the uploaded file's link (${host}) could not be resolved, so nothing was downloaded; retry shortly.`,
  resolvesPrivate: (_raw, host) =>
    `The host of the uploaded file's link (${host}) resolves to a non-public address, so nothing was downloaded; pass the \`file\` object exactly as the chat provided it.`,
  unreachable: (_url, host, code, tried) =>
    `The host of the uploaded file's link (${host}) could not be connected to (${code}, ${tried} tried), so nothing was downloaded; retry shortly.`,
  noLocation: (_url, status) => `The uploaded file's link answered ${status} with no destination, so nothing was downloaded; ask the user to upload the file again.`,
  httpStatus: (_url, status) =>
    `The uploaded file's link answered HTTP ${status}, so nothing was attached; the temporary link may have expired, so ask the user to upload the file again.`,
  tooManyRedirects: (_url, max) => `The uploaded file's link redirected more than ${max} times without arriving at the file, so nothing was downloaded.`,
  outOfTime: (_url, seconds) => `Downloading the uploaded file took longer than the ${seconds} s Zoteus allows, so nothing was attached; retry shortly.`,
  tooLarge: (_url, megabytes) =>
    `The uploaded file is larger than the ${megabytes} MB Zoteus accepts, so nothing was attached; add it through the Zotero app itself.`,
  tooSlow: (_url, seconds) => `The uploaded file was still arriving after the ${seconds} s Zoteus allows, so nothing was attached; retry shortly.`,
  wentQuiet: (_url, seconds) => `The uploaded file stopped arriving: ${seconds} s passed with no further bytes, so nothing was attached; retry shortly.`,
};

/**
 * The bytes of a file the user uploaded in the chat, through the same download helper as
 * `url` and so under the same limits (https, public hosts only, every redirect re-checked,
 * 64 MB, a clock on the body). Named and typed from what the chat says about the file, and
 * checked against the bytes when that says PDF.
 */
async function readUploadedFile(
  args: { file: UploadedFile; filename?: string; content_type?: string },
  ctx: ToolContext,
): Promise<{ source: Source } | { result: ToolHandlerResult }> {
  const f = args.file;
  let got: Awaited<ReturnType<typeof downloadAttachment>>;
  try {
    got = await downloadAttachment(ctx, f.download_url, { wording: UPLOAD_WORDING });
  } catch (e) {
    if (!(e instanceof AttachmentDownloadError)) throw e;
    // The unbounded (stdio) transport words a status as "Download failed (N) for <url>",
    // which would print the signed link; the upload's own sentence does not.
    const message = e.status && !ctx.remoteCaller ? UPLOAD_WORDING.httpStatus(e.url, e.status) : e.message;
    return { result: err('file_download_failed', message) };
  }
  const name = bareFilename(args.filename ?? f.file_name ?? 'upload', 'upload');
  const isPdf = detectKind(got.bytes) === 'pdf';
  let contentType = resolveContentType(name, { explicit: args.content_type ?? f.mime_type, served: got.contentType });
  // A nameless upload served as a generic type is still a PDF when its bytes say so.
  if (isPdf && contentType === 'application/octet-stream') contentType = 'application/pdf';
  if (contentType === 'application/pdf' && !isPdf) {
    return {
      result: err(
        'file_not_pdf',
        `The uploaded file${f.file_name ? ` (${f.file_name})` : ''} is labelled a PDF but its bytes are not one (${got.bytes.length} bytes, no PDF header), so nothing was attached; ask the user to upload the PDF itself.`,
      ),
    };
  }
  return { source: { bytes: got.bytes, filename: withExtensionFor(name, contentType), contentType } };
}

/** Whether these bytes open like an HTML document. Looked for only in the first kilobyte. */
function looksLikeHtml(bytes: Uint8Array): boolean {
  const head = new TextDecoder('utf-8', { fatal: false }).decode(bytes.subarray(0, 1024));
  return /<(?:!doctype\s+html|html|head|body)[\s>]/i.test(head);
}

/**
 * A `url` that served a web page where a file was meant, refused before anything is created.
 *
 * A doi.org link, or an article link, lands on the publisher's page, not the PDF, and that
 * page used to be stored as a `.html` attachment and reported as a success: the user then
 * had an "attachment" that was a cookie banner and a sign-in form. A caller who wants the
 * page itself says so with content_type, which turns this check off.
 */
function webPageRefusal(
  args: { url?: string; content_type?: string },
  source: Source,
  ctx: Caller,
): ToolHandlerResult | undefined {
  if (!args.url || args.content_type) return undefined;
  if (detectKind(source.bytes) === 'pdf') return undefined;
  const htmlType = source.contentType === 'text/html' || source.contentType === 'application/xhtml+xml';
  if (!htmlType && !looksLikeHtml(source.bytes)) return undefined;
  return err(
    'url_is_web_page',
    `${args.url} serves a web page, not a file, so nothing was attached; a DOI or article link usually lands on the publisher's page rather than the PDF. ` +
      `Try \`find_oa: true\`, which looks for an open-access PDF by the item's DOI, or give a direct link to the PDF itself${ctx.remoteCaller ? ', or the PDF the user uploads in the chat as `file`' : ''}. ` +
      'To store the page itself as a snapshot, call again with content_type:"text/html".',
  );
}

/** A `url` whose bytes did not arrive, with the next step that fits why. */
function urlDownloadError(e: AttachmentDownloadError, ctx: Caller): ToolHandlerResult {
  if (e.status === 401 || e.status === 403) {
    return err(
      'url_blocked',
      `${e.url} refused the download (HTTP ${e.status}): the site blocks automated downloads, so nothing was attached. ` +
        (ctx.remoteCaller
          ? 'The user can download the PDF in a browser and upload it in the chat, and it can then be attached as `file`'
          : 'Download it in a browser and attach it with `path`') +
        '; or try `find_oa: true`, which looks for an open-access copy by the item\'s DOI.',
    );
  }
  return err(
    'url_download_failed',
    e.message + (ctx.remoteCaller ? ' If the user has the PDF, they can upload it in the chat and it can be attached as `file`.' : ''),
  );
}

/**
 * The chat's own sandbox, named as though Zoteus could reach it. ChatGPT refers to a file
 * the user uploaded as `/mnt/data/<name>` or `sandbox:/mnt/data/<name>`, and passed that as
 * `path` or `url`. Neither can ever work: the sandbox is the chat's machine, not this one.
 * `sandbox:` is never a real link anywhere; `/mnt/data/` is a real directory on some Linux
 * machines, so it is only treated this way when the caller is remote.
 */
function chatSandboxRef(args: { path?: string; url?: string; file?: UploadedFile }, ctx: Caller): string | undefined {
  for (const ref of [args.url, args.file?.download_url]) {
    if (ref && /^sandbox:/i.test(ref.trim())) return ref;
  }
  if (ctx.remoteCaller && args.path && /^\/mnt\/data\//.test(args.path.trim())) return args.path;
  return undefined;
}

/**
 * The parent, read once before any byte is fetched: a mistyped key used to cost a full
 * download, an item create and a refusal from Zotero at the end, and a key that names a note
 * or another attachment cannot hold a file at all.
 */
async function readParent(
  ctx: ToolContext,
  parent: string,
  lib: LibraryRef,
): Promise<{ item: unknown } | { result: ToolHandlerResult }> {
  let item: any;
  try {
    item = await ctx.router.getItem(parent, { library: lib });
  } catch (e) {
    if ((e as { status?: number } | null)?.status !== 404) throw e;
    return {
      result: err(
        'parent_not_found',
        `Item ${parent} was not found in ${lib.type === 'group' ? `group library ${lib.id}` : 'this library'}, so nothing was downloaded or attached; check the key with zotero_search_items.`,
      ),
    };
  }
  const data = item?.data ?? item ?? {};
  if (data.itemType === 'attachment' || data.itemType === 'note') {
    const owner = typeof data.parentItem === 'string' && data.parentItem ? ` (${data.parentItem})` : '';
    return {
      result: err(
        'parent_not_regular_item',
        `Item ${parent} is ${data.itemType === 'note' ? 'a note' : 'itself an attachment'}, and Zotero hangs files only off regular items, so nothing was downloaded; pass the key of the item it belongs to${owner}.`,
      ),
    };
  }
  return { item };
}

/**
 * Remove the attachment item a failed upload left behind, on the API that created it.
 *
 * The item is created before its bytes are sent, so a refused upload (a full storage quota
 * above all) left an empty PDF attachment under the parent. Worse than clutter: every later
 * `find_oa` on that item answered "already has a PDF" and never tried again. Deleted rather
 * than trashed, since it never held a file and a trashed child still looks like one to a
 * listing that does not filter the trash. Best effort: a failure here is reported, not thrown.
 */
async function removeEmptyAttachment(
  ctx: ToolContext,
  lib: LibraryRef,
  target: 'local' | 'cloud',
  key: string,
): Promise<boolean> {
  try {
    if (target === 'local') await ctx.localWrites!.deleteItems([key], lib);
    else await ctx.web.deleteItems(lib, [key], await ctx.web.currentLibraryVersion(lib));
    return true;
  } catch (e) {
    ctx.logger.warn(`Could not remove empty attachment ${key} after a failed upload: ${e instanceof Error ? e.message : String(e)}`);
    return false;
  }
}

/** The result for bytes that never landed on an attachment item that does exist. */
async function uploadFailed(
  ctx: ToolContext,
  lib: LibraryRef,
  target: 'local' | 'cloud',
  key: string,
  reason: unknown,
  file: { filename: string; size: number },
): Promise<ToolHandlerResult> {
  const removed = await removeEmptyAttachment(ctx, lib, target, key);
  const leftover = removed
    ? `The attachment item created for it (${key}) was removed again, so the parent is as it was.`
    : `The empty attachment item created for it (${key}) could not be removed: delete it with zotero_delete_items before trying again, or find_oa will take it for an existing PDF.`;
  if ((reason as { status?: number } | null)?.status === 413) {
    const mb = (file.size / (1024 * 1024)).toFixed(1);
    return err(
      'storage_full',
      `Zotero file storage is full: ${file.filename} (${mb} MB) would take the library owner past their storage quota, so it was not stored and nothing was attached. ${leftover} ` +
        `Free up space or add storage at ${STORAGE_SETTINGS_URL}${lib.type === 'group' ? ' (a group library uses its owner\'s storage)' : ''}; retrying before that cannot succeed.`,
    );
  }
  const why = reason instanceof Error ? reason.message : String(reason);
  return err('upload_failed', `${file.filename} could not be stored in Zotero, so nothing was attached: ${why} ${leftover}`);
}

/**
 * Attach a file (an upload, a URL, a local path, or an open-access copy found by DOI) to an
 * item as a stored attachment.
 *
 * Two backends, chosen per call: the Zotero desktop app's local API when it is reachable
 * (Zotero 10+, key-free, no storage quota), otherwise the cloud Web API's File Storage
 * protocol. The cloud path matters most for remote deployments, where the desktop app is
 * on the user's loopback and structurally out of reach; there, `file` and `url` are the
 * ways in, since the server fetches the bytes itself and never needs a file on its own disk.
 */
const attachFile: ToolDefinition = {
  name: 'zotero_attach_file',
  title: 'Attach a file (PDF, snapshot) to an item',
  description:
    'Add a stored file attachment (e.g. a PDF full text) under an existing item. Give `parent` (the item key) and exactly one of: `file` (a file the user uploaded in the chat; ChatGPT fills it in with the upload), `url` (a direct link to the file itself; Zoteus downloads it, then stores it), `path` (a file on the machine running Zoteus; on a remote or hosted server that is the server\'s disk, never the user\'s, so it cannot work there), or `find_oa: true` (Zoteus looks the parent item\'s DOI up in OpenAlex and attaches the open-access PDF, if there is one). `find_oa` finds only copies OpenAlex already knows about, which is arXiv, PubMed Central, DOAJ journals and institutional repositories: it is not a way past a paywall. When it attaches nothing the result is not an error, so it is safe to run over many items: `outcome` says why ("already_has_pdf" with the existing `attachment` key, "no_doi", "no_oa_record", "no_oa_copy", "oa_no_pdf_link" with a `landingPage` to give the user, "oa_download_blocked" with the `oaUrl` the user can download themselves). The copy it finds is often the author\'s accepted or submitted manuscript rather than the published version, so the source, the version and the licence come back in the result and go into the attachment\'s title. A `url` that serves a web page rather than a file (a DOI or article link usually does) is refused; pass content_type:"text/html" to store the page on purpose. `filename` and `content_type` are inferred when omitted. Saves through the Zotero desktop app when one is reachable (Zotero 10+ local API; you may be asked once to allow Zoteus write access, choose "Always Allow"), and otherwise through the cloud Web API, which needs ZOTERO_API_KEY with file access and uses your Zotero file-storage quota. Returns `outcome` and, when one was stored, the new attachment key.',
  inputSchema: {
    parent: z.string().describe('Key of the parent item to attach the file to.'),
    file: z
      .object({
        download_url: z.string().describe('Temporary link the chat client serves the uploaded bytes from.'),
        file_id: z.string().describe('The chat client\'s id for the upload.'),
        mime_type: z.string().optional().describe('MIME type of the upload, when the client knows it.'),
        file_name: z.string().optional().describe('Original file name of the upload, when the client knows it.'),
      })
      .optional()
      .describe(
        'A file the user uploaded in the chat, exactly as the chat client passes it (ChatGPT fills this in). Zoteus downloads it from the temporary link and stores it; the link itself is not saved on the attachment. Use this, not `path`, for an uploaded file: `/mnt/data/...` is the chat\'s sandbox, which Zoteus cannot reach.',
      ),
    path: z
      .string()
      .optional()
      .describe('Filesystem path to the file, on the machine running Zoteus. On a remote or hosted server that is the server\'s disk, so it cannot reach the user\'s files: use `file` for an upload or `url` for a direct link there.'),
    url: z
      .string()
      .url()
      .optional()
      .describe('Direct link to the file itself (the PDF, not the article\'s web page); Zoteus downloads it. On remote/hosted servers it must be an https link to a public host (no private or loopback addresses, 64 MB at most).'),
    find_oa: z
      .boolean()
      .optional()
      .describe(
        "Find the open-access PDF for the parent item by its DOI (OpenAlex) and attach it. Use instead of `file`/`url`/`path`, not alongside them. When nothing can be attached (no DOI, no open-access copy, only a landing page, the item already has a PDF, the host blocks the download) the result says so in `outcome`, with any link to give the user, rather than failing.",
      ),
    filename: z.string().optional().describe('File name to store; inferred from the file, path or url if omitted.'),
    content_type: z
      .string()
      .optional()
      .describe('MIME type; inferred when omitted (pdf -> application/pdf). Pass "text/html" to store a web page from `url` on purpose; without it a page is refused.'),
    title: z.string().optional().describe('Attachment title, e.g. "Full Text PDF".'),
    ...libraryArgs,
    library_id: libraryArgs.library_id.describe('Group library to attach the file in (from zotero_groups). Goes to the desktop app when it holds that group (Zotero 10+), otherwise to the cloud.'),
  },
  // ChatGPT passes a file the user uploaded in the chat to the arguments named here, as
  // `{download_url, file_id, mime_type?, file_name?}`. Without it the model could only name
  // the upload by its sandbox path, which no server outside that sandbox can open.
  _meta: { 'openai/fileParams': ['file'] },
  outputSchema: z
    .object({
      outcome: z
        .enum(OUTCOMES)
        .describe(
          'What happened. "attached": a file was stored. Every other value means nothing was attached, for an ordinary reason rather than a failure: "already_has_pdf" (`attachment` is the PDF already there), "no_doi", "no_oa_record" (OpenAlex does not know the DOI), "no_oa_copy" (OpenAlex knows no free copy), "oa_no_pdf_link" (open access, but only a `landingPage` to read it at), "oa_download_blocked" (a free PDF exists at `oaUrl` but Zoteus could not fetch it; `blockedBy` says why).',
        ),
      attachment: z
        .string()
        .optional()
        .describe('Key of the attachment: the one created ("attached"), or the PDF the item already had ("already_has_pdf").'),
      parent: z.string().describe('The item it hangs off.'),
      filename: z.string().optional().describe('File name stored.'),
      bytes: z.number().optional().describe('Size of the stored file.'),
      contentType: z.string().optional().describe('MIME type stored, e.g. "application/pdf".'),
      target: writeTarget,
      alreadyInStorage: z.boolean().optional().describe('True when Zotero already held these bytes and only the item was created (cloud path).'),
      doi: z.string().optional().describe('The DOI find_oa looked up.'),
      landingPage: z
        .string()
        .optional()
        .describe('For "oa_no_pdf_link": the web page where the open-access copy can be read. Give it to the user.'),
      oaUrl: z
        .string()
        .optional()
        .describe('For "oa_download_blocked": the open-access PDF link Zoteus could not download. Give it to the user.'),
      blockedBy: z
        .string()
        .optional()
        .describe('For "oa_download_blocked": what stopped the download, e.g. "http_403", "not_a_pdf", "too_large", "oa_fetch_disabled".'),
      httpStatus: z.number().optional().describe('For "oa_download_blocked": the HTTP status the host answered, when it answered one.'),
      oa: z
        .object({
          url: z.string().describe('The open-access PDF link OpenAlex reported (where the bytes came from, when attached).'),
          source: z.string().optional().describe('Who hosts the copy, as OpenAlex names them, e.g. "arXiv" or "PubMed Central".'),
          version: z
            .enum(['published', 'accepted', 'submitted'])
            .optional()
            .describe('Which version this copy is: "published" (the version of record), "accepted" (the reviewed author manuscript) or "submitted" (a preprint). Absent when OpenAlex does not say.'),
          licence: z.string().optional().describe('The licence the host declares, as OpenAlex reports it, e.g. "cc-by". Absent when none is stated.'),
          landingPage: z.string().optional().describe('The human landing page for this copy, when the location has one.'),
          versionCaveat: z.string().optional().describe('Why this copy is not the publisher’s version of record; absent when it is.'),
        })
        .passthrough()
        .optional()
        .describe('Where an automatically discovered open-access PDF came from, and what version it is. Present for find_oa once a PDF link was found, attached or not.'),
    })
    .passthrough(),
  annotations: { readOnlyHint: false, destructiveHint: false, openWorldHint: true },
  handler: async (args, ctx) => {
    const remote = ctx.remoteCaller;
    const given = (['file', 'url', 'path', 'find_oa'] as const).filter((k) => Boolean(args[k]));
    if (given.length === 0) {
      return err(
        'missing_source',
        remote
          ? 'Provide `file` (a file the user uploaded in the chat), `url` (a direct link to the file), or `find_oa: true` to look for an open-access PDF by the parent item\'s DOI.'
          : 'Provide `path`, `url`, or `find_oa: true` to look for an open-access PDF by the parent item\'s DOI.',
      );
    }
    if (given.length > 1) {
      return err(
        'conflicting_sources',
        `Pass one source, not ${given.length === 2 ? 'both' : 'several'}: this call gave ${given.map((k) => `\`${k}\``).join(' and ')}. Drop all but one and call again, since which file gets attached should not be a coin toss.`,
      );
    }
    const sandbox = chatSandboxRef(args, ctx);
    if (sandbox) {
      return err(
        'chat_sandbox_file',
        `${sandbox} is a file in the chat's own sandbox, which Zoteus cannot reach, so nothing was attached. ` +
          'Pass the uploaded file as `file` instead (the chat fills that argument with the upload itself), or a direct https link to the PDF as `url`.',
      );
    }
    let localPath = args.path;
    if (localPath) {
      try {
        localPath = await resolveCallerPath(localPath, {
          dataDir: await callerRoot(ctx),
          confined: remote,
          mode: 'read',
          argName: 'path',
          alternative:
            'Pass a file the user uploaded in the chat as `file`, or a direct https link to the PDF as `url`: Zoteus fetches those itself, which works on every setup.',
        });
      } catch (e) {
        if (e instanceof CallerPathError) return err('path_refused', e.message);
        throw e;
      }
    }
    // Desktop first for any library the app holds: no cloud key, no quota, bytes never
    // leave the machine. A group the app does not hold is cloud-only.
    const lib = resolveLibrary(ctx, args);
    const useLocal = await desktopTakesWrites(ctx, lib);
    // A group with nowhere to go fails here, before any bytes are fetched.
    if (!useLocal && lib.type === 'group') requireCloud(ctx, lib);
    if (!useLocal && !ctx.capabilities.cloud) {
      return err(
        'no_write_path',
        'Storing a file needs one of two write paths, and neither is available: the Zotero desktop app (Zotero 10+ with the local API enabled, granted once when Zotero asks), or a cloud API key with file access (ZOTERO_API_KEY). ' +
          'If Zoteus is running on a different machine than Zotero, only the cloud key can work, since the desktop local API listens on your own loopback address.',
      );
    }
    const parent = await readParent(ctx, args.parent, lib);
    if ('result' in parent) return parent.result;

    let source: Source;
    let oa: OaPdf | undefined;
    // Where the bytes came from, kept on the attachment. Never an upload's link: that is a
    // temporary signed URL, dead within the hour and meaningless to anyone reading the item.
    let fileUrl: string | undefined;
    if (args.find_oa) {
      const found = await discoverOaPdf(args, ctx, lib, parent.item);
      if ('result' in found) return found.result;
      ({ oa, source } = found);
      fileUrl = oa.url;
    } else if (args.file) {
      const got = await readUploadedFile(args, ctx);
      if ('result' in got) return got.result;
      source = got.source;
    } else {
      try {
        source = await readAttachmentSource(ctx, {
          path: localPath,
          url: args.url,
          filename: args.filename,
          contentType: args.content_type,
          titleHint: args.title,
        });
      } catch (e) {
        if (!(e instanceof AttachmentDownloadError)) throw e;
        return urlDownloadError(e, ctx);
      }
      const page = webPageRefusal(args, source, ctx);
      if (page) return page;
      fileUrl = args.url;
    }
    const { bytes, filename, contentType } = source;
    // The file's provenance travels with it onto the attachment: the URL it came from, and,
    // for a discovered copy, which version of the paper it is. A green open-access manuscript
    // stored as a nameless "Full Text PDF" is the failure this feature has to avoid.
    const attachTitle = args.title ?? (oa ? oaAttachmentTitle(oa) : undefined);
    const oaOut = oa ? oaBlock(oa) : undefined;
    const oaLine = oa ? ` Open access via ${oaQualifier(oa)}; ${versionCaveat(oa.version) ?? 'this is the publisher’s version of record.'}` : '';
    const file = { filename, size: bytes.length };

    if (useLocal) {
      try {
        const attachmentKey = await storeLocalAttachment(
          ctx,
          {
            parent: args.parent,
            bytes,
            filename,
            contentType,
            title: attachTitle,
            url: fileUrl,
          },
          lib,
        );
        return ok(
          { outcome: 'attached', attachment: attachmentKey, parent: args.parent, filename, bytes: bytes.length, contentType, target: 'local', oa: oaOut },
          `Attached ${filename} (${bytes.length} bytes) to item ${args.parent} as ${attachmentKey}.${oaLine}`,
        );
      } catch (e) {
        // The item exists and its bytes never landed: remove it rather than leave an empty
        // attachment, and do not retry on the cloud, which would only repeat the question.
        if (e instanceof AttachmentUploadError) {
          return uploadFailed(ctx, lib, 'local', e.attachmentKey, e.reason, file);
        }
        // Zotero 9 and earlier answer the write endpoints with 404/501. That fails before
        // anything is created, so with a cloud key the same bytes can still go up the Web
        // API instead of dead-ending.
        if (!isLocalWritesUnavailable(e) || !ctx.capabilities.cloud) throw e;
        ctx.logger.info(
          `Local-API attachment writes unavailable (${e instanceof Error ? e.message : e}); using the cloud Web API.`,
        );
      }
    }

    let created: string | undefined;
    let result: Awaited<ReturnType<typeof storeCloudAttachment>>;
    try {
      result = await storeCloudAttachment(
        ctx,
        lib,
        { parent: args.parent, bytes, filename, contentType, title: attachTitle, url: fileUrl },
        { onCreated: (key) => (created = key) },
      );
    } catch (e) {
      // A failure before the item exists (no write access, a malformed item) is the write
      // refusing and stays a thrown error; one after it leaves an empty attachment to undo.
      if (created) return uploadFailed(ctx, lib, 'cloud', created, e, file);
      throw e;
    }
    return ok(
      {
        outcome: 'attached',
        attachment: result.key,
        parent: args.parent,
        filename,
        bytes: bytes.length,
        contentType,
        target: 'cloud',
        alreadyInStorage: result.exists,
        oa: oaOut,
      },
      (result.exists
        ? `${filename} was already in Zotero file storage; attached to item ${args.parent} as ${result.key}.`
        : `Uploaded ${filename} (${bytes.length} bytes) to Zotero file storage and attached it to item ${args.parent} as ${result.key}.`) + oaLine,
    );
  },
};

export default attachFile;
