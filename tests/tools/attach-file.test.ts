import { describe, it, expect, vi, afterEach } from 'vitest';
import attachFile from '../../src/tools/attach-file.js';
import { FAILURE_KIND } from '../../src/registry/registry.js';
import { ZoteroApiError } from '../../src/api/errors.js';
import { DOWNLOAD_USER_AGENT, setOaHostLookup } from '../../src/features/oa/fetch.js';
import { textPagePdf } from '../fixtures/pdf.js';

const PDF_BYTES = new Uint8Array([1, 2, 3, 4]);
const PDF_URL = 'https://arxiv.org/pdf/2501.12345v1';

function pdfFetcher() {
  return {
    fetch: vi.fn(
      async () => new Response(PDF_BYTES, { status: 200, headers: { 'content-type': 'application/pdf' } }),
    ),
  };
}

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

/** A router whose parent item exists, in `lib` (the personal library unless told otherwise). */
function routerFor(lib: { type: 'user' | 'group'; id: number } = { type: 'user', id: 19552201 }) {
  return {
    defaultLibrary: () => lib,
    getItem: vi.fn(async (key: string) => ({ key, data: { key, itemType: 'journalArticle', title: 'Deep Learning' } })),
  };
}

/** Hosted shape: a cloud key and no route to the user's desktop, as on mcp.zoteus.com. */
function makeCtx(over: any = {}): any {
  return {
    config: { local: 'off' },
    capabilities: { cloud: { userID: 19552201, username: 'oscardvs', access: {} }, localApi: false },
    web: fakeWeb(),
    fetcher: pdfFetcher(),
    localWrites: undefined,
    local: undefined,
    router: routerFor(),
    logger: { debug() {}, info() {}, warn() {}, error() {} },
    ...over,
  };
}

const text = (res: any): string => (res.content ?? []).map((c: { text: string }) => c.text).join('\n');
const kind = (res: any) => res[FAILURE_KIND];

afterEach(() => setOaHostLookup(null));

const localWriteResult = {
  successful: [{ index: 0, key: 'LOCALATT', version: 7 }],
  unchanged: [],
  failed: [],
  newLibraryVersion: 7,
};

describe('zotero_attach_file', () => {
  it('requires a path or a url', async () => {
    const res = await attachFile.handler({ parent: 'ITEM1' }, makeCtx());
    expect(res.isError).toBe(true);
  });

  it('stores a url through the cloud Web API when no desktop app is reachable', async () => {
    const ctx = makeCtx();
    const res = await attachFile.handler({ parent: 'ITEM1', url: PDF_URL }, ctx);

    expect(res.isError).toBeFalsy();
    const sc = res.structuredContent as any;
    expect(sc).toMatchObject({
      outcome: 'attached',
      attachment: 'ATT1',
      parent: 'ITEM1',
      target: 'cloud',
      contentType: 'application/pdf',
      bytes: 4,
      alreadyInStorage: false,
    });
    // arXiv PDF urls carry no extension; one is added from the served type.
    expect(sc.filename).toBe('2501.12345v1.pdf');
    // A downloaded file is an imported_url, and keeps its source on the attachment.
    expect(ctx.web.writeItems.mock.calls[0][1][0]).toMatchObject({
      itemType: 'attachment',
      parentItem: 'ITEM1',
      linkMode: 'imported_url',
      contentType: 'application/pdf',
      filename: '2501.12345v1.pdf',
      url: PDF_URL,
    });
    // ...and the bytes actually go up: authorize, POST, register.
    expect(ctx.web.requestUpload).toHaveBeenCalledTimes(1);
    expect(ctx.web.uploadBytes).toHaveBeenCalledTimes(1);
    expect(ctx.web.registerUpload).toHaveBeenCalledWith({ type: 'user', id: 19552201 }, 'ATT1', 'UP1');
  });

  it('reports a storage hit without re-uploading the bytes', async () => {
    const ctx = makeCtx({ web: fakeWeb({ requestUpload: vi.fn(async () => ({ exists: 1 })) }) });
    const res = await attachFile.handler({ parent: 'ITEM1', url: PDF_URL }, ctx);
    expect((res.structuredContent as any).alreadyInStorage).toBe(true);
    expect(ctx.web.uploadBytes).not.toHaveBeenCalled();
  });

  it('prefers the desktop app when it is reachable, leaving the cloud untouched', async () => {
    const writeItems = vi.fn(async () => localWriteResult);
    const uploadFile = vi.fn(async () => {});
    const ctx = makeCtx({
      capabilities: { cloud: { userID: 19552201, access: {} }, localApi: true },
      localWrites: { hasStoredKey: () => true, writeItems, uploadFile },
    });
    const res = await attachFile.handler({ parent: 'ITEM1', url: PDF_URL }, ctx);

    expect((res.structuredContent as any).target).toBe('local');
    expect(uploadFile).toHaveBeenCalledTimes(1);
    expect(ctx.web.writeItems).not.toHaveBeenCalled();
  });

  it('falls back to the cloud when the desktop local API has no write endpoints (Zotero 9)', async () => {
    const writeItems = vi.fn(async () => {
      throw new Error('Local API local write failed (404): No endpoint found');
    });
    const ctx = makeCtx({
      capabilities: { cloud: { userID: 19552201, access: {} }, localApi: true },
      localWrites: { hasStoredKey: () => true, writeItems, uploadFile: vi.fn() },
    });
    const res = await attachFile.handler({ parent: 'ITEM1', url: PDF_URL }, ctx);

    expect(res.isError).toBeFalsy();
    expect((res.structuredContent as any).target).toBe('cloud');
    expect(ctx.web.uploadBytes).toHaveBeenCalledTimes(1);
  });

  it('removes the local attachment item whose bytes never landed, and does not retry on the cloud', async () => {
    // Retrying would only ask the question again; leaving the item would leave an empty PDF
    // attachment that every later find_oa reads as "already has a PDF".
    const deleteItems = vi.fn(async () => {});
    const ctx = makeCtx({
      capabilities: { cloud: { userID: 19552201, access: {} }, localApi: true },
      localWrites: {
        hasStoredKey: () => true,
        writeItems: vi.fn(async () => localWriteResult),
        uploadFile: vi.fn(async () => {
          throw new Error('Local API file-bytes upload failed (404): gone');
        }),
        deleteItems,
      },
    });
    const res = await attachFile.handler({ parent: 'ITEM1', url: PDF_URL }, ctx);
    expect(res.isError).toBe(true);
    expect(kind(res)).toBe('upload_failed');
    expect(text(res)).toMatch(/LOCALATT\) was removed again/);
    expect(deleteItems).toHaveBeenCalledWith(['LOCALATT'], { type: 'user', id: 19552201 });
    expect(ctx.web.writeItems).not.toHaveBeenCalled();
  });

  it('follows a configured group default past the desktop app to the cloud (#61)', async () => {
    const writeItems = vi.fn(async () => localWriteResult);
    const uploadFile = vi.fn(async () => {});
    const ctx = makeCtx({
      capabilities: { cloud: { userID: 19552201, access: {} }, localApi: true },
      localWrites: { hasStoredKey: () => true, writeItems, uploadFile },
      router: routerFor({ type: 'group', id: 456 }),
    });
    const res = await attachFile.handler({ parent: 'ITEM1', url: PDF_URL }, ctx);

    expect((res.structuredContent as any).target).toBe('cloud');
    expect(writeItems).not.toHaveBeenCalled();
    expect(uploadFile).not.toHaveBeenCalled();
    expect(ctx.web.writeItems).toHaveBeenCalledWith({ type: 'group', id: 456 }, expect.any(Array));
  });

  it('attaches in a group the desktop app holds through the desktop, addressed to that group', async () => {
    const writeItems = vi.fn(async () => localWriteResult);
    const uploadFile = vi.fn(async () => {});
    const ctx = makeCtx({
      capabilities: { cloud: null, localApi: true, localGroupIds: [456] },
      localWrites: { hasStoredKey: () => true, writeItems, uploadFile },
      router: routerFor({ type: 'group', id: 456 }),
    });
    const res = await attachFile.handler({ parent: 'ITEM1', url: PDF_URL }, ctx);

    expect((res.structuredContent as any).target).toBe('local');
    expect((writeItems.mock.calls[0] as unknown[])[1]).toEqual({ type: 'group', id: 456 });
    expect((uploadFile.mock.calls[0] as unknown[])[2]).toEqual({ type: 'group', id: 456 });
    expect(ctx.web.writeItems).not.toHaveBeenCalled();
  });

  it('refuses a group target with no cloud key before downloading anything (#61)', async () => {
    const ctx = makeCtx({
      capabilities: { cloud: null, localApi: true },
      localWrites: { hasStoredKey: () => true, writeItems: vi.fn(), uploadFile: vi.fn() },
      router: routerFor({ type: 'group', id: 456 }),
    });
    await expect(attachFile.handler({ parent: 'ITEM1', url: PDF_URL }, ctx)).rejects.toThrow(
      /cloud API key/,
    );
    expect(ctx.fetcher.fetch).not.toHaveBeenCalled();
    expect(ctx.localWrites.writeItems).not.toHaveBeenCalled();
  });

  it('explains both write paths when neither is available, before downloading anything', async () => {
    const ctx = makeCtx({ capabilities: { cloud: null, localApi: false } });
    const res = await attachFile.handler({ parent: 'ITEM1', url: PDF_URL }, ctx);

    expect(res.isError).toBe(true);
    const text = res.content.map((c: { text: string }) => c.text).join('\n');
    expect(text).toMatch(/ZOTERO_API_KEY/);
    expect(text).toMatch(/desktop/i);
    expect(ctx.fetcher.fetch).not.toHaveBeenCalled();
  });

  it('surfaces a failed download as a tool error, not an empty attachment', async () => {
    const ctx = makeCtx({ fetcher: { fetch: vi.fn(async () => new Response('nope', { status: 404 })) } });
    const res = await attachFile.handler({ parent: 'ITEM1', url: PDF_URL }, ctx);

    expect(res.isError).toBe(true);
    expect(res.content[0].text).toMatch(/404/);
    expect(ctx.web.writeItems).not.toHaveBeenCalled();
  });

  /**
   * On a hosted deployment `url` is a tenant naming a host to the operator's box. The bytes
   * of the cloud metadata service, or of a loopback service, must not land in a library,
   * and the refusal has to come before any request and read as a sentence, not a stack.
   */
  it('refuses a hosted tenant a url into the deployment, before any request and without any write', async () => {
    const ctx = makeCtx({ remoteCaller: true });
    const res = await attachFile.handler({ parent: 'ITEM1', url: 'http://169.254.169.254/latest/meta-data/' }, ctx);

    expect(res.isError).toBe(true);
    expect(res.content[0].text).toMatch(/hosted Zoteus fetches only over https from public hosts/);
    expect(ctx.fetcher.fetch).not.toHaveBeenCalled();
    expect(ctx.web.writeItems).not.toHaveBeenCalled();
  });
});

describe('zotero_attach_file: downloads say who is asking', () => {
  // Zenodo was measured answering 403 to a request with no User-Agent and serving the PDF
  // to one that said zoteus/1.27.
  it('sends the Zoteus User-Agent on a local url download', async () => {
    const ctx = makeCtx();
    await attachFile.handler({ parent: 'ITEM1', url: PDF_URL }, ctx);
    const init = ctx.fetcher.fetch.mock.calls[0][1];
    expect(init.headers['user-agent']).toBe(DOWNLOAD_USER_AGENT);
    expect(DOWNLOAD_USER_AGENT).toMatch(/^zoteus\/\d+\.\d+\.\d+\S* \(\+https:\/\/zoteus\.com\)$/);
  });

  it('sends it through the bounded transport on a hosted url download', async () => {
    setOaHostLookup(async () => ['93.184.216.34']);
    const ctx = makeCtx({ remoteCaller: true });
    const res = await attachFile.handler({ parent: 'ITEM1', url: PDF_URL }, ctx);
    expect(res.isError).toBeFalsy();
    const init = ctx.fetcher.fetch.mock.calls[0][1];
    expect(init.headers['user-agent']).toBe(DOWNLOAD_USER_AGENT);
  });
});

describe('zotero_attach_file: a url that cannot be stored says what to do next', () => {
  it('names a 403 as a site that blocks automated downloads, with the remote next step', async () => {
    setOaHostLookup(async () => ['93.184.216.34']);
    const ctx = makeCtx({ remoteCaller: true, fetcher: { fetch: vi.fn(async () => new Response('no', { status: 403 })) } });
    const res = await attachFile.handler({ parent: 'ITEM1', url: PDF_URL }, ctx);
    expect(res.isError).toBe(true);
    expect(kind(res)).toBe('url_blocked');
    expect(text(res)).toMatch(/blocks automated downloads/);
    expect(text(res)).toMatch(/`file`/);
    expect(text(res)).toMatch(/find_oa/);
    expect(text(res)).not.toContain('`path`');
    expect(ctx.web.writeItems).not.toHaveBeenCalled();
  });

  it('gives a local caller `path` as the way round a 401', async () => {
    const ctx = makeCtx({ fetcher: { fetch: vi.fn(async () => new Response('no', { status: 401 })) } });
    const res = await attachFile.handler({ parent: 'ITEM1', url: PDF_URL }, ctx);
    expect(kind(res)).toBe('url_blocked');
    expect(text(res)).toMatch(/`path`/);
  });

  // A doi.org link that lands on a publisher page used to become a .html "attachment".
  it('refuses a url that serves a web page, before anything is created', async () => {
    const page = new TextEncoder().encode('<!DOCTYPE html><html><head><title>Article</title></head><body>Sign in</body></html>');
    const ctx = makeCtx({
      fetcher: { fetch: vi.fn(async () => new Response(page, { status: 200, headers: { 'content-type': 'text/html; charset=utf-8' } })) },
    });
    const res = await attachFile.handler({ parent: 'ITEM1', url: 'https://doi.org/10.1038/nature14539' }, ctx);
    expect(res.isError).toBe(true);
    expect(kind(res)).toBe('url_is_web_page');
    expect(text(res)).toMatch(/serves a web page, not a file/);
    expect(text(res)).toMatch(/find_oa/);
    expect(ctx.web.writeItems).not.toHaveBeenCalled();
  });

  it('catches a web page whose server calls it a PDF', async () => {
    const page = new TextEncoder().encode('\n  <html><body>Verify you are human</body></html>');
    const ctx = makeCtx({
      fetcher: { fetch: vi.fn(async () => new Response(page, { status: 200, headers: { 'content-type': 'application/pdf' } })) },
    });
    const res = await attachFile.handler({ parent: 'ITEM1', url: PDF_URL }, ctx);
    expect(kind(res)).toBe('url_is_web_page');
  });

  it('stores the page on purpose when content_type says text/html', async () => {
    const page = new TextEncoder().encode('<!doctype html><html><body>Snapshot</body></html>');
    const ctx = makeCtx({
      fetcher: { fetch: vi.fn(async () => new Response(page, { status: 200, headers: { 'content-type': 'text/html' } })) },
    });
    const res = await attachFile.handler({ parent: 'ITEM1', url: 'https://example.com/page', content_type: 'text/html' }, ctx);
    expect(res.isError).toBeFalsy();
    expect(res.structuredContent).toMatchObject({ outcome: 'attached', contentType: 'text/html' });
  });
});

describe('zotero_attach_file: the parent is checked before any byte moves', () => {
  it('refuses a parent key that does not exist', async () => {
    const ctx = makeCtx();
    ctx.router.getItem = vi.fn(async () => {
      throw new ZoteroApiError({ status: 404, message: 'Not found.' });
    });
    const res = await attachFile.handler({ parent: 'NOSUCH1', url: PDF_URL }, ctx);
    expect(res.isError).toBe(true);
    expect(kind(res)).toBe('parent_not_found');
    expect(ctx.fetcher.fetch).not.toHaveBeenCalled();
    expect(ctx.web.writeItems).not.toHaveBeenCalled();
  });

  it('refuses a note or an attachment as the parent, naming the item it belongs to', async () => {
    const ctx = makeCtx();
    ctx.router.getItem = vi.fn(async () => ({ key: 'ATTX', data: { itemType: 'attachment', parentItem: 'REAL1' } }));
    const res = await attachFile.handler({ parent: 'ATTX', url: PDF_URL }, ctx);
    expect(kind(res)).toBe('parent_not_regular_item');
    expect(text(res)).toContain('REAL1');
    expect(ctx.fetcher.fetch).not.toHaveBeenCalled();
  });

  it('lets any other read failure through as it was', async () => {
    const ctx = makeCtx();
    ctx.router.getItem = vi.fn(async () => {
      throw new ZoteroApiError({ status: 503, message: 'Zotero is temporarily unavailable.' });
    });
    await expect(attachFile.handler({ parent: 'ITEM1', url: PDF_URL }, ctx)).rejects.toThrow(/temporarily unavailable/);
  });
});

describe('zotero_attach_file: the chat sandbox is named for what it is', () => {
  it('refuses a sandbox: url anywhere, pointing at `file`', async () => {
    const ctx = makeCtx();
    const res = await attachFile.handler({ parent: 'ITEM1', url: 'sandbox:/mnt/data/paper.pdf' }, ctx);
    expect(kind(res)).toBe('chat_sandbox_file');
    expect(text(res)).toMatch(/chat's own sandbox/);
    expect(text(res)).toMatch(/`file`/);
    expect(ctx.fetcher.fetch).not.toHaveBeenCalled();
  });

  it('refuses a /mnt/data path from a remote caller', async () => {
    const res = await attachFile.handler({ parent: 'ITEM1', path: '/mnt/data/paper.pdf' }, makeCtx({ remoteCaller: true }));
    expect(kind(res)).toBe('chat_sandbox_file');
  });
});

/**
 * The attachment item is created before its bytes are sent. A 413 (the owner's storage is
 * full) used to leave an empty PDF attachment behind, blamed the batch size, and turned every
 * later find_oa on that item into "already has a PDF".
 */
describe('zotero_attach_file: a failed upload leaves nothing behind', () => {
  function quotaFull() {
    return vi.fn(async () => {
      throw new ZoteroApiError({ status: 413, message: 'Zotero file storage is full.' });
    });
  }

  it('removes the empty attachment on 413 and says storage is full, not batch size', async () => {
    const web = fakeWeb({
      requestUpload: quotaFull(),
      deleteItems: vi.fn(async () => {}),
      currentLibraryVersion: vi.fn(async () => 42),
    });
    const ctx = makeCtx({ web });
    const res = await attachFile.handler({ parent: 'ITEM1', url: PDF_URL }, ctx);
    expect(res.isError).toBe(true);
    expect(kind(res)).toBe('storage_full');
    expect(text(res)).toMatch(/Zotero file storage is full/);
    expect(text(res)).toContain('https://www.zotero.org/settings/storage');
    expect(text(res)).toMatch(/ATT1\) was removed again/);
    expect(text(res)).not.toMatch(/batch size/);
    expect(web.deleteItems).toHaveBeenCalledWith({ type: 'user', id: 19552201 }, ['ATT1'], 42);
    expect(web.uploadBytes).not.toHaveBeenCalled();
  });

  it('says so, and how to clean up, when the empty attachment cannot be removed', async () => {
    const web = fakeWeb({
      requestUpload: quotaFull(),
      deleteItems: vi.fn(async () => {
        throw new Error('412');
      }),
      currentLibraryVersion: vi.fn(async () => 42),
    });
    const res = await attachFile.handler({ parent: 'ITEM1', url: PDF_URL }, makeCtx({ web }));
    expect(kind(res)).toBe('storage_full');
    expect(text(res)).toMatch(/could not be removed/);
    expect(text(res)).toMatch(/zotero_delete_items/);
  });

  it('removes it after any other upload failure too', async () => {
    const web = fakeWeb({
      uploadBytes: vi.fn(async () => {
        throw new ZoteroApiError({ status: 500, message: 'File storage upload failed (500).' });
      }),
      deleteItems: vi.fn(async () => {}),
      currentLibraryVersion: vi.fn(async () => 7),
    });
    const res = await attachFile.handler({ parent: 'ITEM1', url: PDF_URL }, makeCtx({ web }));
    expect(kind(res)).toBe('upload_failed');
    expect(text(res)).toMatch(/File storage upload failed \(500\)/);
    expect(web.deleteItems).toHaveBeenCalledWith({ type: 'user', id: 19552201 }, ['ATT1'], 7);
  });

  it('leaves a refusal to create the item as the thrown error it was', async () => {
    const web = fakeWeb({
      writeItems: vi.fn(async () => {
        throw new ZoteroApiError({ status: 403, message: 'Access denied: the API key cannot WRITE.' });
      }),
      deleteItems: vi.fn(),
    });
    await expect(attachFile.handler({ parent: 'ITEM1', url: PDF_URL }, makeCtx({ web }))).rejects.toThrow(/cannot WRITE/);
    expect(web.deleteItems).not.toHaveBeenCalled();
  });
});

/**
 * ChatGPT passes a file the user uploaded to the argument named in `openai/fileParams`, as
 * `{download_url, file_id, mime_type?, file_name?}`. download_url is a temporary signed link
 * on an OpenAI host: fetched under the same limits as `url`, and never stored.
 */
describe('zotero_attach_file: a file uploaded in the chat', () => {
  const PDF = textPagePdf();
  const SIGNED = 'https://files.oaiusercontent.com/file-abc123?se=2026-12-18T12%3A00%3A00Z&sig=SECRETSIG';
  const upload = { download_url: SIGNED, file_id: 'file-abc123', mime_type: 'application/pdf', file_name: 'lecun2015.pdf' };

  function servesPdf(bytes: Uint8Array = PDF, type = 'application/octet-stream') {
    return { fetch: vi.fn(async () => new Response(bytes, { status: 200, headers: { 'content-type': type } })) };
  }

  it('downloads it through the bounded transport and stores it under its own name, without the signed link', async () => {
    setOaHostLookup(async () => ['93.184.216.34']);
    const ctx = makeCtx({ remoteCaller: true, fetcher: servesPdf() });
    const res = await attachFile.handler({ parent: 'ITEM1', file: upload }, ctx);

    expect(res.isError).toBeFalsy();
    expect(res.structuredContent).toMatchObject({
      outcome: 'attached',
      filename: 'lecun2015.pdf',
      contentType: 'application/pdf',
      bytes: PDF.length,
      target: 'cloud',
    });
    const [url, init, opts] = ctx.fetcher.fetch.mock.calls[0];
    expect(url).toBe(SIGNED);
    expect(init.redirect).toBe('manual');
    expect(typeof opts.fetchImpl).toBe('function');
    const written = ctx.web.writeItems.mock.calls[0][1][0];
    expect(written).toMatchObject({ linkMode: 'imported_file', filename: 'lecun2015.pdf', contentType: 'application/pdf' });
    expect(written.url).toBeUndefined();
    expect(JSON.stringify(written)).not.toContain('oaiusercontent');
    expect(text(res)).not.toContain('SECRETSIG');
  });

  it('types a nameless upload from its bytes', async () => {
    setOaHostLookup(async () => ['93.184.216.34']);
    const ctx = makeCtx({ remoteCaller: true, fetcher: servesPdf() });
    const res = await attachFile.handler({ parent: 'ITEM1', file: { download_url: SIGNED, file_id: 'file-abc123' } }, ctx);
    expect(res.structuredContent).toMatchObject({ outcome: 'attached', contentType: 'application/pdf', filename: 'upload.pdf' });
  });

  it('refuses an upload labelled PDF whose bytes are not one', async () => {
    setOaHostLookup(async () => ['93.184.216.34']);
    const html = new TextEncoder().encode('<html><body>not a pdf</body></html>');
    const ctx = makeCtx({ remoteCaller: true, fetcher: servesPdf(html, 'text/html') });
    const res = await attachFile.handler({ parent: 'ITEM1', file: upload }, ctx);
    expect(res.isError).toBe(true);
    expect(kind(res)).toBe('file_not_pdf');
    expect(ctx.web.writeItems).not.toHaveBeenCalled();
  });

  it('refuses a download_url into the deployment, as `url` is refused', async () => {
    const ctx = makeCtx({ remoteCaller: true, fetcher: servesPdf() });
    const res = await attachFile.handler(
      { parent: 'ITEM1', file: { download_url: 'http://169.254.169.254/latest/meta-data/', file_id: 'x' } },
      ctx,
    );
    expect(kind(res)).toBe('file_download_failed');
    expect(ctx.fetcher.fetch).not.toHaveBeenCalled();
  });

  it('never prints the signed link when the download fails', async () => {
    const ctx = makeCtx({ fetcher: { fetch: vi.fn(async () => new Response('expired', { status: 403 })) } });
    const res = await attachFile.handler({ parent: 'ITEM1', file: upload }, ctx);
    expect(kind(res)).toBe('file_download_failed');
    expect(text(res)).toMatch(/upload the file again/);
    expect(text(res)).not.toContain('SECRETSIG');
    expect(text(res)).not.toContain('oaiusercontent');
  });

  it('is one source among the others, not an extra', async () => {
    const ctx = makeCtx();
    const res = await attachFile.handler({ parent: 'ITEM1', file: upload, url: PDF_URL }, ctx);
    expect(kind(res)).toBe('conflicting_sources');
    expect(ctx.fetcher.fetch).not.toHaveBeenCalled();
  });

  it('is what a remote caller is told to use when nothing was given', async () => {
    const res = await attachFile.handler({ parent: 'ITEM1' }, makeCtx({ remoteCaller: true }));
    expect(kind(res)).toBe('missing_source');
    expect(text(res)).toMatch(/`file`/);
    expect(text(res)).not.toContain('`path`');
  });
});
