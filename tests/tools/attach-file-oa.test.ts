import { describe, it, expect, vi, beforeEach, afterAll } from 'vitest';
import attachFile from '../../src/tools/attach-file.js';
import { OpenAlexError, type OaAnswer, type OaPdf } from '../../src/features/scholar/openalex.js';
import { setOaHostLookup } from '../../src/features/oa/fetch.js';
import { FAILURE_KIND } from '../../src/registry/registry.js';
import { textPagePdf } from '../fixtures/pdf.js';

/**
 * zotero_attach_file with find_oa, in the hosted shape (a cloud key, no route to the user's
 * desktop) that tests/tools/attach-file.test.ts established.
 *
 * Nothing here touches a real library or the network: the DNS seam is stubbed, ctx.fetcher
 * and ctx.web are vi.fn()s, and every refusal asserts that NO write was attempted, because a
 * refusal that still creates an empty attachment is the failure worth testing for.
 */

const PDF = textPagePdf();
const SIGNIN_PAGE = new TextEncoder().encode(
  '<!doctype html><html><body><h1>Sign in to read this article</h1></body></html>',
);

const OA: OaPdf = {
  url: 'https://arxiv.org/pdf/2501.12345v1',
  source: 'arXiv',
  version: 'submitted',
  licence: 'cc-by',
  landingPage: 'https://arxiv.org/abs/2501.12345v1',
};

beforeEach(() => setOaHostLookup(async () => ['93.184.216.34']));
afterAll(() => setOaHostLookup(null));

function fakeWeb(over: any = {}) {
  return {
    writeItems: vi.fn(async () => ({
      successful: [{ index: 0, key: 'ATT1', version: 1 }],
      unchanged: [],
      failed: [],
      newLibraryVersion: 1,
    })),
    requestUpload: vi.fn(async () => ({
      url: 'https://s3.example/upload',
      contentType: 'multipart/form-data',
      prefix: 'PRE',
      suffix: 'SUF',
      uploadKey: 'UP1',
    })),
    uploadBytes: vi.fn(async () => undefined),
    registerUpload: vi.fn(async () => undefined),
    ...over,
  };
}

function served(bytes: Uint8Array, contentType?: string) {
  return vi.fn(async () => new Response(bytes, { status: 200, headers: contentType ? { 'content-type': contentType } : {} }));
}

/**
 * What OpenAlex answers, in the shape `ScholarGraph.openAccess` returns. `oa` may be an
 * OaPdf (open, with a PDF), null (closed), a whole OaAnswer, or an Error to throw.
 */
function answerFor(oa: OaPdf | OaAnswer | null): OaAnswer {
  if (oa === null) return { pdf: null, isOa: false };
  if ('isOa' in oa) return oa;
  return { pdf: oa, isOa: true };
}

function makeCtx(over: any = {}): any {
  const {
    item = { data: { itemType: 'journalArticle', title: 'Deep Learning', DOI: '10.1038/nature14539' } },
    children = { data: [] },
    oa = OA,
    fetch = served(PDF, 'application/pdf'),
    ...rest
  } = over;
  return {
    config: { local: 'off', oaFetch: true },
    capabilities: { cloud: { userID: 19552201, username: 'oscardvs', access: {} }, localApi: false },
    web: fakeWeb(),
    fetcher: { fetch },
    localWrites: undefined,
    local: undefined,
    scholar: { openAccess: vi.fn(async () => (oa instanceof Error ? Promise.reject(oa) : answerFor(oa))) },
    router: {
      defaultLibrary: () => ({ type: 'user', id: 19552201 }),
      getItem: vi.fn(async () => item),
      getItemChildren: vi.fn(async () => children),
    },
    logger: { debug() {}, info() {}, warn() {}, error() {} },
    ...rest,
  };
}

function text(res: any): string {
  return (res.content ?? []).map((c: { text: string }) => c.text).join('\n');
}

/** The summary line alone, which is what a client that shows one line shows. */
function summary(res: any): string {
  return res.content?.[0]?.text ?? '';
}

const kind = (res: any) => res[FAILURE_KIND];

describe('zotero_attach_file find_oa: the happy path carries provenance', () => {
  it('attaches the discovered PDF and records where it came from and which version it is', async () => {
    const ctx = makeCtx();
    const res = await attachFile.handler({ parent: 'ITEM1', find_oa: true }, ctx);

    expect(res.isError).toBeFalsy();
    const sc = res.structuredContent as any;
    expect(sc).toMatchObject({
      outcome: 'attached',
      attachment: 'ATT1',
      parent: 'ITEM1',
      target: 'cloud',
      contentType: 'application/pdf',
      bytes: PDF.length,
      filename: '2501.12345v1.pdf',
    });
    // The block a caller reads: source, version, licence, and why the version matters.
    expect(sc.oa).toMatchObject({ url: OA.url, source: 'arXiv', version: 'submitted', licence: 'cc-by' });
    expect(sc.oa.versionCaveat).toMatch(/preprint/);
    expect(text(res)).toMatch(/arXiv, submitted manuscript, cc-by/);

    // The provenance Zotero itself keeps: the source URL, and a title that says what this is.
    const written = ctx.web.writeItems.mock.calls[0][1][0];
    expect(written).toMatchObject({
      itemType: 'attachment',
      parentItem: 'ITEM1',
      linkMode: 'imported_url',
      contentType: 'application/pdf',
      url: OA.url,
      title: 'Open-access PDF (arXiv, submitted manuscript, cc-by)',
    });
    // The bytes that went up are the ones that came down (the upload wraps them in the
    // multipart prefix/suffix the authorization step handed back).
    const body = ctx.web.uploadBytes.mock.calls[0][2] as Uint8Array;
    expect(body.length).toBe('PRE'.length + PDF.length + 'SUF'.length);
    expect(new TextDecoder().decode(body.subarray(3, 8))).toBe('%PDF-');
    expect(ctx.scholar.openAccess).toHaveBeenCalledWith('10.1038/nature14539');
  });

  it('keeps an explicit title and filename when the caller gave them', async () => {
    const ctx = makeCtx();
    const res = await attachFile.handler({ parent: 'ITEM1', find_oa: true, title: 'Full Text PDF', filename: 'lecun2015' }, ctx);
    expect(res.isError).toBeFalsy();
    expect((res.structuredContent as any).filename).toBe('lecun2015.pdf');
    expect(ctx.web.writeItems.mock.calls[0][1][0].title).toBe('Full Text PDF');
  });

  it('reads the DOI out of Extra for an item type with no DOI field', async () => {
    const ctx = makeCtx({
      item: { data: { itemType: 'bookSection', title: 'A chapter', extra: 'DOI: 10.1007/978-3-030-12345-6_7' } },
    });
    const res = await attachFile.handler({ parent: 'ITEM1', find_oa: true }, ctx);
    expect(res.isError).toBeFalsy();
    expect(ctx.scholar.openAccess).toHaveBeenCalledWith('10.1007/978-3-030-12345-6_7');
  });

  // arXiv and many repositories serve a PDF as application/octet-stream. The bytes are what
  // matter, and these bytes are a PDF.
  it('accepts real PDF bytes served as application/octet-stream', async () => {
    const ctx = makeCtx({ fetch: served(PDF, 'application/octet-stream') });
    const res = await attachFile.handler({ parent: 'ITEM1', find_oa: true }, ctx);
    expect(res.isError).toBeFalsy();
    expect((res.structuredContent as any).contentType).toBe('application/pdf');
  });

  it('attaches through the desktop app when one is reachable, with the same provenance', async () => {
    // Declared with a rest parameter so the assertion on `mock.calls[0][0][0]` below
    // typechecks: a `vi.fn(async () => ...)` has a zero-length call tuple.
    const writeItems = vi.fn(async (..._args: any[]) => ({
      successful: [{ index: 0, key: 'LOCALATT', version: 7 }],
      unchanged: [],
      failed: [],
      newLibraryVersion: 7,
    }));
    const uploadFile = vi.fn(async () => {});
    const ctx = makeCtx({
      capabilities: { cloud: { userID: 19552201, access: {} }, localApi: true },
      localWrites: { hasStoredKey: () => true, writeItems, uploadFile },
    });
    const res = await attachFile.handler({ parent: 'ITEM1', find_oa: true }, ctx);
    expect((res.structuredContent as any).target).toBe('local');
    expect(writeItems.mock.calls[0][0][0]).toMatchObject({
      url: OA.url,
      title: 'Open-access PDF (arXiv, submitted manuscript, cc-by)',
    });
    expect(ctx.web.writeItems).not.toHaveBeenCalled();
  });
});

describe('zotero_attach_file find_oa: bad arguments are still errors', () => {
  it('names find_oa as a third way when nothing at all was given', async () => {
    const res = await attachFile.handler({ parent: 'ITEM1' }, makeCtx());
    expect(res.isError).toBe(true);
    expect(text(res)).toMatch(/find_oa/);
    expect(kind(res)).toBe('missing_source');
  });

  it('refuses find_oa alongside an explicit url instead of silently picking one', async () => {
    const ctx = makeCtx();
    const res = await attachFile.handler({ parent: 'ITEM1', find_oa: true, url: 'https://example.com/a.pdf' }, ctx);
    expect(res.isError).toBe(true);
    expect(text(res)).toMatch(/not both/);
    expect(kind(res)).toBe('conflicting_sources');
    expect(ctx.fetcher.fetch).not.toHaveBeenCalled();
  });

  it('refuses a parent that does not exist, before asking OpenAlex anything', async () => {
    const ctx = makeCtx();
    ctx.router.getItem = vi.fn(async () => {
      throw Object.assign(new Error('Not found.'), { status: 404 });
    });
    const res = await attachFile.handler({ parent: 'NOSUCH1', find_oa: true }, ctx);
    expect(res.isError).toBe(true);
    expect(kind(res)).toBe('parent_not_found');
    expect(text(res)).toMatch(/NOSUCH1 was not found/);
    expect(ctx.scholar.openAccess).not.toHaveBeenCalled();
  });
});

/**
 * Run over a reading list, find_oa answers "nothing to attach" for most items, for reasons
 * that are facts about the paper, not failures of the tool. ChatGPT's analytics counts every
 * isError as a failure, and counted 40% of attach_file calls that way. Each of these is now
 * a result with an `outcome`, a summary that says nothing was attached and what to do, and
 * no write.
 */
describe('zotero_attach_file find_oa: an answer of "nothing to attach" is a result, not an error', () => {
  it('an item with no DOI', async () => {
    const ctx = makeCtx({ item: { data: { itemType: 'book', title: 'No identifiers here' } } });
    const res = await attachFile.handler({ parent: 'ITEM1', find_oa: true }, ctx);
    expect(res.isError).toBeFalsy();
    expect(res.structuredContent).toMatchObject({ outcome: 'no_doi', parent: 'ITEM1' });
    expect(summary(res)).toMatch(/^Nothing was attached: item ITEM1 records no DOI/);
    expect(summary(res)).toMatch(/`url`.*`path`/);
    expect(ctx.scholar.openAccess).not.toHaveBeenCalled();
    expect(ctx.fetcher.fetch).not.toHaveBeenCalled();
    expect(ctx.web.writeItems).not.toHaveBeenCalled();
  });

  it('an item that already has a PDF, which is the state the user wanted, with its key', async () => {
    const ctx = makeCtx({
      children: { data: [{ key: 'PDFKEY', data: { itemType: 'attachment', contentType: 'application/pdf', filename: 'x.pdf' } }] },
    });
    const res = await attachFile.handler({ parent: 'ITEM1', find_oa: true }, ctx);
    expect(res.isError).toBeFalsy();
    expect(res.structuredContent).toMatchObject({ outcome: 'already_has_pdf', attachment: 'PDFKEY', parent: 'ITEM1' });
    expect(summary(res)).toMatch(/^Nothing was attached: item ITEM1 already has a PDF \(attachment PDFKEY\)/);
    expect(ctx.scholar.openAccess).not.toHaveBeenCalled();
    expect(ctx.fetcher.fetch).not.toHaveBeenCalled();
  });

  it('still looks when the only child is a note or a snapshot', async () => {
    const ctx = makeCtx({
      children: {
        data: [
          { key: 'NOTE1', data: { itemType: 'note' } },
          { key: 'SNAP1', data: { itemType: 'attachment', contentType: 'text/html', filename: 'page.html' } },
        ],
      },
    });
    const res = await attachFile.handler({ parent: 'ITEM1', find_oa: true }, ctx);
    expect(res.isError).toBeFalsy();
    expect((res.structuredContent as any).outcome).toBe('attached');
    expect(ctx.scholar.openAccess).toHaveBeenCalled();
  });

  it('reports "no open-access copy" only when OpenAlex actually said so', async () => {
    const ctx = makeCtx({ oa: null });
    const res = await attachFile.handler({ parent: 'ITEM1', find_oa: true }, ctx);
    expect(res.isError).toBeFalsy();
    expect(res.structuredContent).toMatchObject({ outcome: 'no_oa_copy', doi: '10.1038/nature14539' });
    expect(summary(res)).toMatch(/^Nothing was attached: OpenAlex reports no open-access copy/);
    expect(ctx.fetcher.fetch).not.toHaveBeenCalled();
  });

  it('separates "OpenAlex has no such record" from "no free copy"', async () => {
    const ctx = makeCtx({ oa: new OpenAlexError(404, 'OpenAlex 404 for https://api.openalex.org/works/doi:10.1/x') });
    const res = await attachFile.handler({ parent: 'ITEM1', find_oa: true }, ctx);
    expect(res.isError).toBeFalsy();
    expect((res.structuredContent as any).outcome).toBe('no_oa_record');
    expect(text(res)).toMatch(/has no record of DOI/);
    expect(text(res)).not.toMatch(/no open-access copy/);
    // The provider's own message quotes the URL; the sentence the caller gets does not.
    expect(text(res)).not.toContain('api.openalex.org');
  });

  // 7 of 40 failed attaches in one sample: OpenAlex says is_oa:true and names no pdf_url.
  // Calling that "no open-access copy ... paywall" was false; the page is the answer.
  it('an open-access work with only a landing page is not reported as paywalled', async () => {
    const ctx = makeCtx({
      oa: { pdf: null, isOa: true, landing: { url: 'https://zenodo.org/records/123', source: 'Zenodo' } },
    });
    const res = await attachFile.handler({ parent: 'ITEM1', find_oa: true }, ctx);
    expect(res.isError).toBeFalsy();
    expect(res.structuredContent).toMatchObject({ outcome: 'oa_no_pdf_link', landingPage: 'https://zenodo.org/records/123' });
    expect(summary(res)).toMatch(/^Nothing was attached: OpenAlex reports DOI 10\.1038\/nature14539 as open access via Zenodo/);
    expect(summary(res)).toContain('https://zenodo.org/records/123');
    expect(text(res)).not.toMatch(/paywall|no open-access copy/);
    expect(ctx.fetcher.fetch).not.toHaveBeenCalled();
    expect(ctx.web.writeItems).not.toHaveBeenCalled();
  });

  it('falls back to the DOI resolver when OpenAlex names no page at all', async () => {
    const ctx = makeCtx({ oa: { pdf: null, isOa: true } });
    const res = await attachFile.handler({ parent: 'ITEM1', find_oa: true }, ctx);
    expect(res.structuredContent).toMatchObject({ outcome: 'oa_no_pdf_link', landingPage: 'https://doi.org/10.1038/nature14539' });
  });

  it('checks later child pages before downloading a duplicate PDF', async () => {
    const ctx = makeCtx();
    const children = Array.from({ length: 100 }, (_, i) => ({ key: `NOTE${i}`, data: { itemType: 'note' } }));
    children.push({ key: 'EXISTINGPDF', data: { itemType: 'attachment', contentType: 'application/pdf' } } as any);
    ctx.router.getItemChildren = vi.fn(async (_key: string, { start = 0, limit = 25 }: any) => ({
      data: children.slice(start, start + limit), totalResults: 101, lastModifiedVersion: 4,
    }));
    const result = await attachFile.handler({ parent: 'ITEM1', find_oa: true }, ctx);
    expect(result.isError).toBeFalsy();
    expect(result.structuredContent).toMatchObject({ outcome: 'already_has_pdf', attachment: 'EXISTINGPDF' });
    expect(ctx.scholar.openAccess).not.toHaveBeenCalled();
    expect(ctx.web.writeItems).not.toHaveBeenCalled();
  });
});

describe('zotero_attach_file find_oa: real failures stay errors', () => {
  it('never reports a provider outage as evidence that no free copy exists', async () => {
    const ctx = makeCtx({ oa: new OpenAlexError(503, 'OpenAlex 503 for https://api.openalex.org/works/doi:10.1/x') });
    const res = await attachFile.handler({ parent: 'ITEM1', find_oa: true }, ctx);
    expect(res.isError).toBe(true);
    expect(kind(res)).toBe('openalex_unavailable');
    expect(text(res)).toMatch(/HTTP 503/);
    expect(text(res)).toMatch(/provider failing, not evidence/);
    expect(ctx.fetcher.fetch).not.toHaveBeenCalled();
    expect(ctx.web.writeItems).not.toHaveBeenCalled();
  });

  it('lets an error that is not an OpenAlex status through unchanged', async () => {
    const ctx = makeCtx({ oa: new Error('Zotero took longer than the 25s budget') });
    await expect(attachFile.handler({ parent: 'ITEM1', find_oa: true }, ctx)).rejects.toThrow(/budget/);
  });

  it('a repository whose host cannot be reached is a failure worth retrying, not an answer', async () => {
    setOaHostLookup(async () => {
      throw new Error('ENOTFOUND');
    });
    const ctx = makeCtx();
    const res = await attachFile.handler({ parent: 'ITEM1', find_oa: true }, ctx);
    expect(res.isError).toBe(true);
    expect(kind(res)).toBe('oa_download_failed');
    expect(text(res)).toMatch(/could not be resolved/);
    expect(ctx.web.writeItems).not.toHaveBeenCalled();
  });
});

describe('ZOTEUS_OA_FETCH=false reports the link and downloads nothing', () => {
  it('names the URL it found as a blocked download, and writes nothing', async () => {
    const ctx = makeCtx({ config: { local: 'off', oaFetch: false } });
    const res = await attachFile.handler({ parent: 'ITEM1', find_oa: true }, ctx);

    expect(res.isError).toBeFalsy();
    expect(res.structuredContent).toMatchObject({ outcome: 'oa_download_blocked', oaUrl: OA.url, blockedBy: 'oa_fetch_disabled' });
    const message = text(res);
    // Discovery still happened and its answer is visible.
    expect(message).toContain(OA.url);
    expect(message).toMatch(/arXiv, submitted manuscript, cc-by/);
    expect(message).toMatch(/ZOTEUS_OA_FETCH/);
    // ...but no byte left the deployment, and nothing was written.
    expect(ctx.fetcher.fetch).not.toHaveBeenCalled();
    expect(ctx.web.writeItems).not.toHaveBeenCalled();
    expect(ctx.web.uploadBytes).not.toHaveBeenCalled();
  });
});

describe('the bytes decide what gets attached', () => {
  it('reports an HTML sign-in page as a blocked download, naming what was served, and writes nothing', async () => {
    const ctx = makeCtx({ fetch: served(SIGNIN_PAGE, 'text/html') });
    const res = await attachFile.handler({ parent: 'ITEM1', find_oa: true }, ctx);

    expect(res.isError).toBeFalsy();
    expect(res.structuredContent).toMatchObject({ outcome: 'oa_download_blocked', blockedBy: 'not_a_pdf', oaUrl: OA.url });
    expect(summary(res)).toMatch(/^Nothing was attached/);
    expect(text(res)).toMatch(/is not a PDF/);
    expect(text(res)).toMatch(/text\/html/);
    expect(ctx.web.writeItems).not.toHaveBeenCalled();
    expect(ctx.web.requestUpload).not.toHaveBeenCalled();
    expect(ctx.web.uploadBytes).not.toHaveBeenCalled();
  });

  // The nastier one: only the magic number can catch a paywall page whose server insists it
  // is a PDF. The served content type is reported and never believed.
  it('refuses HTML bytes served as application/pdf', async () => {
    const ctx = makeCtx({ fetch: served(SIGNIN_PAGE, 'application/pdf') });
    const res = await attachFile.handler({ parent: 'ITEM1', find_oa: true }, ctx);

    expect((res.structuredContent as any).outcome).toBe('oa_download_blocked');
    expect(text(res)).toMatch(/is not a PDF/);
    expect(text(res)).toMatch(/no PDF header/);
    expect(ctx.web.writeItems).not.toHaveBeenCalled();
    expect(ctx.web.uploadBytes).not.toHaveBeenCalled();
  });

  it('reports a host that answers 404 without saying open access is absent', async () => {
    const ctx = makeCtx({ fetch: vi.fn(async () => new Response('gone', { status: 404 })) });
    const res = await attachFile.handler({ parent: 'ITEM1', find_oa: true }, ctx);
    expect(res.isError).toBeFalsy();
    expect(res.structuredContent).toMatchObject({ outcome: 'oa_download_blocked', blockedBy: 'http_404', httpStatus: 404 });
    expect(text(res)).toMatch(/answered HTTP 404/);
    expect(text(res)).not.toMatch(/no open-access copy/);
    expect(ctx.web.writeItems).not.toHaveBeenCalled();
  });

  it('says a 403 is a bot wall, and hands the link over', async () => {
    const ctx = makeCtx({ fetch: vi.fn(async () => new Response('forbidden', { status: 403 })) });
    const res = await attachFile.handler({ parent: 'ITEM1', find_oa: true }, ctx);
    expect(res.isError).toBeFalsy();
    expect(res.structuredContent).toMatchObject({ outcome: 'oa_download_blocked', blockedBy: 'http_403', oaUrl: OA.url });
    expect(summary(res)).toMatch(/blocks automated downloads/);
    expect(summary(res)).toMatch(/Give the user that link/);
  });
});

/**
 * On the hosted server `path` is the server's disk. Advising it there sent ChatGPT round a
 * loop: it passed `/mnt/data/x.pdf`, its own sandbox, and was refused again.
 */
describe('a remote caller is never told to use `path`', () => {
  const cases: Array<[string, any]> = [
    ['no_doi', { item: { data: { itemType: 'book', title: 'No identifiers here' } } }],
    ['already_has_pdf', { children: { data: [{ key: 'PDFKEY', data: { itemType: 'attachment', contentType: 'application/pdf' } }] } }],
    ['no_oa_record', { oa: new OpenAlexError(404, 'x') }],
    ['no_oa_copy', { oa: null }],
    ['oa_no_pdf_link', { oa: { pdf: null, isOa: true, landing: { url: 'https://zenodo.org/records/1' } } }],
    ['oa_download_blocked', { fetch: vi.fn(async () => new Response('forbidden', { status: 403 })) }],
  ];
  it.each(cases)('%s', async (outcome, over) => {
    const res = await attachFile.handler({ parent: 'ITEM1', find_oa: true }, makeCtx({ ...over, remoteCaller: true }));
    expect(res.isError).toBeFalsy();
    expect((res.structuredContent as any).outcome).toBe(outcome);
    expect(summary(res)).toMatch(/^Nothing was attached/);
    expect(summary(res)).not.toContain('`path`');
    expect(summary(res)).toMatch(/`file`|`url`/);
  });

  it('nor in the sentence a failed open-access download carries', async () => {
    setOaHostLookup(async () => {
      throw new Error('ENOTFOUND');
    });
    const res = await attachFile.handler({ parent: 'ITEM1', find_oa: true }, makeCtx({ remoteCaller: true }));
    expect(res.isError).toBe(true);
    expect(text(res)).not.toContain('`path`');
    expect(text(res)).toContain('`file`');
  });
});

/**
 * The SDK checks the structuredContent of every non-error result against the advertised
 * outputSchema and turns a mismatch into a broken call. Every outcome is parsed here
 * explicitly, so a field made required again cannot slip through.
 */
describe('every outcome validates against the advertised outputSchema', () => {
  const runs: Array<[string, any]> = [
    ['attached', {}],
    ['already_has_pdf', { children: { data: [{ key: 'PDFKEY', data: { itemType: 'attachment', contentType: 'application/pdf' } }] } }],
    ['no_doi', { item: { data: { itemType: 'book', title: 'No identifiers here' } } }],
    ['no_oa_record', { oa: new OpenAlexError(404, 'x') }],
    ['no_oa_copy', { oa: null }],
    ['oa_no_pdf_link', { oa: { pdf: null, isOa: true, landing: { url: 'https://zenodo.org/records/1' } } }],
    ['oa_download_blocked', { fetch: served(SIGNIN_PAGE, 'text/html') }],
  ];
  it.each(runs)('%s', async (outcome, over) => {
    const res = await attachFile.handler({ parent: 'ITEM1', find_oa: true }, makeCtx(over));
    expect(res.isError).toBeFalsy();
    const parsed = attachFile.outputSchema!.safeParse(res.structuredContent);
    expect(parsed.success).toBe(true);
    expect((parsed.data as any).outcome).toBe(outcome);
  });
});
