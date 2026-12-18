import { describe, it, expect, vi } from 'vitest';
import getFulltext from '../../src/tools/get-fulltext.js';
import { FAILURE_KIND } from '../../src/registry/registry.js';
import { ZoteroApiError } from '../../src/api/errors.js';
import { parseLoosePageRange } from '../../src/features/fulltext/pdf-pages.js';
import { extractHtmlSnapshotText } from '../../src/features/fulltext/html-snapshot.js';
import { buildEpub, buildZip } from '../fixtures/epub.js';
import { buildPdf } from '../fixtures/pdf.js';

/**
 * What zotero_get_fulltext answers when there is no full text, and how it chooses the
 * attachment to read. OpenAI's plugin analytics counted 9.91% of 15,318 ChatGPT calls to
 * this tool as failures, and most were answers about the item (no file, a file the hosted
 * server cannot reach, a scan) dressed as errors. These pin the split: facts about the item
 * come back as mode "unavailable" results, faults stay errors with a logged cause.
 */

const enc = new TextEncoder();

/** One text page: pdfjs extracts "Hello PDF". */
const PDF_BYTES = buildPdf([
  '<< /Type /Catalog /Pages 2 0 R >>',
  '<< /Type /Pages /Kids [3 0 R] /Count 1 >>',
  '<< /Type /Page /Parent 2 0 R /MediaBox [0 0 200 200] /Contents 4 0 R /Resources << /Font << /F1 5 0 R >> >> >>',
  { dict: '', stream: enc.encode('BT /F1 24 Tf 20 100 Td (Hello PDF) Tj ET') },
  '<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>',
]);

/** One page with nothing on it: a PDF with no text layer and no image either. */
const BLANK_PDF = buildPdf([
  '<< /Type /Catalog /Pages 2 0 R >>',
  '<< /Type /Pages /Kids [3 0 R] /Count 1 >>',
  '<< /Type /Page /Parent 2 0 R /MediaBox [0 0 200 200] /Contents 4 0 R >>',
  { dict: '', stream: enc.encode('') },
]);

const SNAPSHOT_HTML =
  '<!DOCTYPE html><html><head><title>Ignored head</title><script>var tracking = 1;</script></head>' +
  '<body><h1>Coral reefs</h1><p>Bleaching events have tripled since 1980.</p></body></html>';

const ABSTRACT = 'We measure bleaching across 100 reefs and find it tripled.';

type Child = { key: string; data: Record<string, unknown>; links?: unknown };

const pdfChild = (key = 'ATT01', linkMode = 'imported_file'): Child => ({
  key,
  data: { itemType: 'attachment', contentType: 'application/pdf', filename: `${key}.pdf`, linkMode },
});
const htmlChild = (key = 'SNAP01'): Child => ({
  key,
  data: { itemType: 'attachment', contentType: 'text/html', filename: 'snapshot.html', linkMode: 'imported_url' },
});
const linkChild = (key = 'LINK01'): Child => ({
  key,
  data: { itemType: 'attachment', contentType: 'application/pdf', linkMode: 'linked_url', url: 'https://example.org/p.pdf' },
});

/**
 * A context with a parent PARENT01 (with an abstract unless told otherwise) and the given
 * children. `files` maps an attachment key to its bytes, or to an error the cloud throws;
 * `indexed` maps a key to the text Zotero has indexed for it.
 */
function ctx(opts: {
  children?: Child[];
  files?: Record<string, Uint8Array | Error>;
  indexed?: Record<string, string>;
  remote?: boolean;
  abstract?: string | null;
  items?: Record<string, unknown>;
  over?: Record<string, unknown>;
}) {
  const parent = {
    key: 'PARENT01',
    data: {
      itemType: 'journalArticle',
      title: 'Reef bleaching',
      ...(opts.abstract === null ? {} : { abstractNote: opts.abstract ?? ABSTRACT }),
    },
  };
  const items: Record<string, unknown> = { PARENT01: parent, ...(opts.items ?? {}) };
  const c = {
    config: { dataDir: '/tmp' },
    remoteCaller: Boolean(opts.remote),
    router: {
      defaultLibrary: () => ({ type: 'user', id: 1 }),
      getItem: vi.fn(async (key: string) => {
        if (!items[key]) throw new ZoteroApiError({ status: 404, message: 'Not found.' });
        return items[key];
      }),
      getItemChildren: vi.fn(async () => ({ data: opts.children ?? [pdfChild()], totalResults: 1, lastModifiedVersion: 1 })),
      getFullText: vi.fn(async (key: string) => {
        const text = opts.indexed?.[key];
        return text ? { content: text, indexedChars: text.length, totalChars: text.length } : null;
      }),
    },
    web: {
      downloadFileBytes: vi.fn(async (_lib: unknown, key: string) => {
        const file = opts.files?.[key];
        if (file instanceof Error) throw file;
        if (!file) throw new ZoteroApiError({ status: 404, message: 'Not found. The item/collection key or library may be wrong.' });
        return { bytes: file, contentType: 'application/octet-stream' };
      }),
    },
    search: { hasEmbedder: false, embed: async () => [] },
    ...(opts.over ?? {}),
  } as any;
  return c;
}

const textOf = (res: any): string => (res.content ?? []).map((x: { text: string }) => x.text).join('\n');
const kindOf = (res: any): string | undefined => res[FAILURE_KIND];
const downloadedKeys = (c: any): string[] => c.web.downloadFileBytes.mock.calls.map((call: unknown[]) => call[1]);

describe('attachment choice', () => {
  it('skips a web link and reads the stored PDF instead', async () => {
    const c = ctx({ children: [linkChild(), pdfChild()], files: { ATT01: PDF_BYTES } });
    const res = await getFulltext.handler({ item_key: 'PARENT01' }, c);
    const sc = res.structuredContent as any;
    expect(res.isError).toBeFalsy();
    expect(sc.attachmentKey).toBe('ATT01');
    expect(sc.text).toContain('Hello PDF');
    // The link was never asked about: Zotero never indexes one and it has no file.
    expect(c.router.getFullText).not.toHaveBeenCalledWith('LINK01', expect.anything());
    expect(downloadedKeys(c)).toEqual(['ATT01']);
  });

  it('answers link_only, without a request per link, when web links are all the item has', async () => {
    const c = ctx({ children: [linkChild('LINK01'), linkChild('LINK02')] });
    const res = await getFulltext.handler({ item_key: 'PARENT01' }, c);
    const sc = res.structuredContent as any;
    expect(res.isError).toBeFalsy();
    expect(sc.mode).toBe('unavailable');
    expect(sc.reason).toBe('link_only');
    expect(sc.attachmentKey).toBeUndefined();
    expect(textOf(res)).toContain('2 web links');
    expect(c.router.getFullText).not.toHaveBeenCalled();
    expect(c.web.downloadFileBytes).not.toHaveBeenCalled();
  });

  it('on a hosted server, reads a linked PDF from the index alone and falls through to the snapshot', async () => {
    const c = ctx({
      remote: true,
      children: [htmlChild(), pdfChild('LINKED1', 'linked_file')],
      files: { SNAP01: enc.encode(SNAPSHOT_HTML) },
    });
    const res = await getFulltext.handler({ item_key: 'PARENT01' }, c);
    const sc = res.structuredContent as any;
    expect(res.isError).toBeFalsy();
    // The PDF ranks first (format before link mode), its index is asked, and its file is
    // not: a linked file is on the user's disk, out of a remote server's reach.
    expect(c.router.getFullText.mock.calls.map((call: unknown[]) => call[0])).toEqual(['LINKED1', 'SNAP01']);
    expect(downloadedKeys(c)).toEqual(['SNAP01']);
    expect(sc.attachmentKey).toBe('SNAP01');
    expect(sc.fulltextSource).toBe('html');
    // And the reader is told the text is not from the first-choice attachment.
    expect(sc.notice).toContain('Attachment LINKED1');
    expect(sc.notice).toContain('so this text is from attachment SNAP01');
  });

  it('on a hosted server, still returns a linked file whose text Zotero indexed and synced', async () => {
    const c = ctx({
      remote: true,
      children: [pdfChild('LINKED1', 'linked_file')],
      indexed: { LINKED1: 'Indexed text of a linked PDF.' },
    });
    const res = await getFulltext.handler({ item_key: 'PARENT01' }, c);
    const sc = res.structuredContent as any;
    expect(sc.fulltextSource).toBe('zotero');
    expect(sc.text).toContain('linked PDF');
    expect(c.web.downloadFileBytes).not.toHaveBeenCalled();
  });

  it('ranks a stored PDF before a linked one', async () => {
    const c = ctx({
      children: [pdfChild('LINKED1', 'linked_file'), pdfChild('STORED1', 'imported_file')],
      indexed: { LINKED1: 'linked text', STORED1: 'stored text' },
    });
    const res = await getFulltext.handler({ item_key: 'PARENT01' }, c);
    expect((res.structuredContent as any).attachmentKey).toBe('STORED1');
  });

  it('falls through to the next attachment when the first has no file anywhere', async () => {
    const c = ctx({
      children: [pdfChild('ATT01'), { key: 'EPUB01', data: { itemType: 'attachment', contentType: 'application/epub+zip', filename: 'b.epub', linkMode: 'imported_file' } }],
      files: { EPUB01: buildEpub() },
    });
    const res = await getFulltext.handler({ item_key: 'PARENT01' }, c);
    const sc = res.structuredContent as any;
    expect(res.isError).toBeFalsy();
    expect(sc.attachmentKey).toBe('EPUB01');
    expect(sc.fulltextSource).toBe('epub');
    expect(downloadedKeys(c)).toEqual(['ATT01', 'EPUB01']);
  });

  it('reads an attachment key exactly as given, with no fall-through', async () => {
    const c = ctx({
      items: { ATT01: { key: 'ATT01', data: { itemType: 'attachment', contentType: 'application/pdf', filename: 'a.pdf', linkMode: 'imported_file', parentItem: 'PARENT01' } } },
    });
    const res = await getFulltext.handler({ item_key: 'ATT01' }, c);
    const sc = res.structuredContent as any;
    expect(sc.reason).toBe('no_cloud_copy');
    expect(sc.attachmentKey).toBe('ATT01');
    expect(c.router.getItemChildren).not.toHaveBeenCalled();
    expect(downloadedKeys(c)).toEqual(['ATT01']);
    // The abstract is still offered: the parent is fetched for it.
    expect(sc.abstract).toBe(ABSTRACT);
  });

  it('answers link_only for a web-link attachment key, without asking for its file', async () => {
    const c = ctx({ items: { LINK01: { key: 'LINK01', data: { ...linkChild().data, parentItem: 'PARENT01' } } } });
    const res = await getFulltext.handler({ item_key: 'LINK01' }, c);
    expect((res.structuredContent as any).reason).toBe('link_only');
    expect(c.web.downloadFileBytes).not.toHaveBeenCalled();
  });

  it('stops at a fault rather than trying the next attachment, and stays an error', async () => {
    const c = ctx({
      children: [pdfChild('ATT01'), htmlChild()],
      files: {
        ATT01: new ZoteroApiError({ status: 429, message: 'Too many requests. Retry after 30 s.' }),
        SNAP01: enc.encode(SNAPSHOT_HTML),
      },
    });
    const res = await getFulltext.handler({ item_key: 'PARENT01' }, c);
    expect(res.isError).toBe(true);
    expect(kindOf(res)).toBe('file_unreachable');
    expect(textOf(res)).toContain('Too many requests');
    expect(downloadedKeys(c)).toEqual(['ATT01']);
  });
});

describe('HTML snapshots', () => {
  it('returns the text of an unindexed snapshot, and says it has no pages', async () => {
    const c = ctx({ children: [htmlChild()], files: { SNAP01: enc.encode(SNAPSHOT_HTML) } });
    const res = await getFulltext.handler({ item_key: 'PARENT01' }, c);
    const sc = res.structuredContent as any;
    expect(res.isError).toBeFalsy();
    expect(sc.mode).toBe('document');
    expect(sc.fulltextSource).toBe('html');
    expect(sc.pageSource).toBe('none');
    expect(sc.totalPages).toBeUndefined();
    expect(sc.text).toContain('Coral reefs');
    expect(sc.text).toContain('Bleaching events have tripled');
    expect(sc.text).not.toContain('tracking');
    expect(sc.notice).toMatch(/no fixed pages/);
    expect(textOf(res).split('\n')[0]).toContain('extracted from the HTML snapshot directly');
  });

  it('reads the page out of a zipped snapshot, by the attachment file name', async () => {
    const zipped = buildZip([
      { name: 'frame.html', data: '<html><body><p>An advert frame.</p></body></html>' },
      { name: 'snapshot.html', data: SNAPSHOT_HTML },
      { name: 'style.css', data: 'body { color: red }' },
    ]);
    const c = ctx({ children: [htmlChild()], files: { SNAP01: zipped } });
    const res = await getFulltext.handler({ item_key: 'PARENT01', query: 'bleaching' }, c);
    const sc = res.structuredContent as any;
    expect(sc.fulltextSource).toBe('html');
    expect(sc.passages[0].text).toContain('Bleaching events');
    expect(JSON.stringify(sc.passages)).not.toContain('advert');
  });

  it('answers page_range with the head and says a web page has no pages', async () => {
    const c = ctx({ children: [htmlChild()], files: { SNAP01: enc.encode(SNAPSHOT_HTML) } });
    const res = await getFulltext.handler({ item_key: 'PARENT01', page_range: '2-3' }, c);
    const sc = res.structuredContent as any;
    expect(sc.mode).toBe('page_range');
    expect(sc.text).toContain('Coral reefs');
    expect(sc.notice).toContain('An HTML snapshot has no fixed pages');
    expect(downloadedKeys(c)).toEqual(['SNAP01']);
  });

  it('does not download an indexed snapshot again to look for pages it cannot have', async () => {
    const c = ctx({ children: [htmlChild()], indexed: { SNAP01: 'Indexed snapshot text.' } });
    const res = await getFulltext.handler({ item_key: 'PARENT01', page_range: '1' }, c);
    const sc = res.structuredContent as any;
    expect(sc.pageSource).toBe('none');
    expect(sc.notice).toContain('no fixed pages');
    expect(sc.notice).not.toMatch(/PDF/);
    expect(c.web.downloadFileBytes).not.toHaveBeenCalled();
  });

  it('decodes a page in its declared character set', () => {
    // "café" in windows-1252: the é is the single byte 0xE9, which is not valid UTF-8.
    const head = enc.encode('<html><head><meta charset="windows-1252"></head><body><p>caf');
    const bytes = new Uint8Array([...head, 0xe9, ...enc.encode('</p></body></html>')]);
    expect(extractHtmlSnapshotText(bytes)).toBe('café');
  });

  it('returns null for a page with no text', () => {
    expect(extractHtmlSnapshotText(enc.encode('<html><body><img src="a.png"></body></html>'))).toBeNull();
  });
});

describe('no full text is an answer, not an error', () => {
  it('returns the abstract, labelled as the abstract, for an item with no attachment', async () => {
    const c = ctx({ children: [] });
    const res = await getFulltext.handler({ item_key: 'PARENT01' }, c);
    const sc = res.structuredContent as any;
    expect(res.isError).toBeFalsy();
    expect(sc).toMatchObject({
      item_key: 'PARENT01',
      mode: 'unavailable',
      available: false,
      reason: 'no_attachment',
      fulltextSource: 'abstract',
      abstract: ABSTRACT,
      title: 'Reef bleaching',
    });
    expect(sc.attachmentKey).toBeUndefined();
    // Never in `text`: the `fetch` tool, and every caller that reads `text`, would take it
    // for the body of the paper.
    expect(sc.text).toBeUndefined();
    expect(sc.nextStep).toMatch(/Attach the PDF/);
    const summary = textOf(res).split('\n')[0]!;
    expect(summary).toContain('abstract only, not the full text');
    expect(summary).toContain('no page to cite');
  });

  it('says there is no abstract either when there is none', async () => {
    const res = await getFulltext.handler({ item_key: 'PARENT01' }, ctx({ children: [], abstract: null }));
    const sc = res.structuredContent as any;
    expect(sc.fulltextSource).toBeUndefined();
    expect(sc.abstract).toBeUndefined();
    expect(textOf(res)).toContain('no abstract');
  });

  it('on a hosted server, says the file is not in Zotero cloud storage, never that the key is wrong', async () => {
    const c = ctx({ remote: true, children: [pdfChild()] });
    const res = await getFulltext.handler({ item_key: 'PARENT01' }, c);
    const sc = res.structuredContent as any;
    expect(res.isError).toBeFalsy();
    expect(sc.reason).toBe('no_cloud_copy');
    const text = textOf(res);
    expect(text).toContain("not in Zotero's cloud storage");
    expect(text).toContain('WebDAV');
    expect(text).toContain('linked file');
    expect(text).toMatch(/upload the PDF in this chat/i);
    expect(text).not.toMatch(/key .*may be wrong/);
    expect(sc.abstract).toBe(ABSTRACT);
  });

  it('locally, replaces the 404 wording with what it means here', async () => {
    const c = ctx({ children: [pdfChild()] });
    const res = await getFulltext.handler({ item_key: 'PARENT01' }, c);
    const text = textOf(res);
    expect((res.structuredContent as any).reason).toBe('no_cloud_copy');
    expect(text).toContain("Zotero's cloud storage holds no copy of it");
    expect(text).not.toMatch(/key .*may be wrong/);
    expect(text).not.toMatch(/upload the PDF in this chat/i);
  });

  it('answers no_text_layer for a PDF with no text at all', async () => {
    const c = ctx({ children: [pdfChild()], files: { ATT01: BLANK_PDF } });
    const res = await getFulltext.handler({ item_key: 'PARENT01' }, c);
    const sc = res.structuredContent as any;
    if (sc?.reason === undefined && res.isError) return; // pdfjs-dist absent: parse_failed instead
    expect(res.isError).toBeFalsy();
    expect(sc.reason).toBe('no_text_layer');
    expect(sc.notice).toContain('zotero_pdf_images');
  });

  it('answers unsupported_format for a file Zoteus cannot read', async () => {
    const c = ctx({
      children: [{ key: 'IMG01', data: { itemType: 'attachment', contentType: 'image/png', filename: 'fig.png', linkMode: 'imported_file' } }],
      files: { IMG01: new Uint8Array([0x89, 0x50, 0x4e, 0x47, 1, 2, 3]) },
    });
    const res = await getFulltext.handler({ item_key: 'PARENT01' }, c);
    const sc = res.structuredContent as any;
    expect(sc.reason).toBe('unsupported_format');
    expect(sc.notice).toContain('image/png');
  });

  it('lists every attachment tried when more than one was', async () => {
    const c = ctx({ children: [pdfChild('ATT01'), pdfChild('ATT02')] });
    const res = await getFulltext.handler({ item_key: 'PARENT01' }, c);
    const sc = res.structuredContent as any;
    expect(sc.reason).toBe('no_cloud_copy');
    expect(sc.attachmentKey).toBe('ATT01');
    expect(sc.attachmentsTried).toEqual([
      { attachmentKey: 'ATT01', filename: 'ATT01.pdf', outcome: 'no_cloud_copy' },
      { attachmentKey: 'ATT02', filename: 'ATT02.pdf', outcome: 'no_cloud_copy' },
    ]);
  });

  it('matches the advertised outputSchema in every unavailable variant', async () => {
    const big = { ...pdfChild('BIG01'), links: { enclosure: { length: 50 * 1024 * 1024 } } };
    const variants: Array<[string, ReturnType<typeof ctx>, string]> = [
      ['no_attachment', ctx({ children: [] }), 'PARENT01'],
      ['no_attachment', ctx({ children: [], abstract: null }), 'PARENT01'],
      ['link_only', ctx({ children: [linkChild()] }), 'PARENT01'],
      ['no_cloud_copy', ctx({ children: [pdfChild()], remote: true }), 'PARENT01'],
      ['no_cloud_copy', ctx({ children: [pdfChild('L1', 'linked_file')], remote: true }), 'PARENT01'],
      ['no_cloud_copy', ctx({ children: [pdfChild('A1'), pdfChild('A2')] }), 'PARENT01'],
      ['too_large', ctx({ children: [big] }), 'PARENT01'],
      ['unsupported_format', ctx({ children: [{ key: 'Z1', data: { itemType: 'attachment', filename: 'x.bin', linkMode: 'imported_file' } }], files: { Z1: new Uint8Array([9, 9, 9]) } }), 'PARENT01'],
      ['no_text_layer', ctx({ children: [pdfChild()], files: { ATT01: BLANK_PDF } }), 'PARENT01'],
    ];
    for (const [reason, c, key] of variants) {
      const res = await getFulltext.handler({ item_key: key }, c);
      if (reason === 'no_text_layer' && res.isError) continue; // pdfjs-dist absent here
      expect(res.isError, reason).toBeFalsy();
      const sc = res.structuredContent as any;
      expect(sc.reason).toBe(reason);
      const parsed = getFulltext.outputSchema!.safeParse(sc);
      expect(parsed.success, `${reason}: ${JSON.stringify(parsed.error?.issues)}`).toBe(true);
    }
  });
});

describe('errors that stay errors carry their cause', () => {
  it('fallback:false on an unindexed attachment is not_indexed', async () => {
    const res = await getFulltext.handler({ item_key: 'PARENT01', fallback: false }, ctx({}));
    expect(res.isError).toBe(true);
    expect(kindOf(res)).toBe('not_indexed');
  });

  it('a file that claims to be a PDF and does not parse is parse_failed', async () => {
    const c = ctx({ children: [pdfChild()], files: { ATT01: new Uint8Array([1, 2, 3]) } });
    const res = await getFulltext.handler({ item_key: 'PARENT01' }, c);
    expect(res.isError).toBe(true);
    expect(kindOf(res)).toBe('parse_failed');
  });

  it('an outline over the size limit is outline_too_large', async () => {
    const big = { ...pdfChild('BIG01'), links: { enclosure: { length: 50 * 1024 * 1024 } } };
    const res = await getFulltext.handler({ item_key: 'PARENT01', outline: true }, ctx({ children: [big] }));
    expect(res.isError).toBe(true);
    expect(kindOf(res)).toBe('outline_too_large');
  });

  it('an outline asked of an EPUB is outline_not_pdf', async () => {
    const c = ctx({
      children: [{ key: 'EPUB01', data: { itemType: 'attachment', contentType: 'application/epub+zip', filename: 'b.epub', linkMode: 'imported_file' } }],
      files: { EPUB01: buildEpub() },
    });
    const res = await getFulltext.handler({ item_key: 'PARENT01', outline: true }, c);
    expect(res.isError).toBe(true);
    expect(kindOf(res)).toBe('outline_not_pdf');
  });

  it('ocr:true with OCR off is ocr_off', async () => {
    const c = ctx({ children: [pdfChild()], files: { ATT01: BLANK_PDF } });
    const res = await getFulltext.handler({ item_key: 'PARENT01', ocr: true }, c);
    if (kindOf(res) === 'parse_failed') return; // pdfjs-dist absent here
    expect(res.isError).toBe(true);
    expect(kindOf(res)).toBe('ocr_off');
  });
});

describe('page_range', () => {
  it.each([
    [3, { from: 3, to: 3 }],
    ['3', { from: 3, to: 3 }],
    ['3-7', { from: 3, to: 7 }],
    ['3\u20137', { from: 3, to: 7 }],
    ['3\u20147', { from: 3, to: 7 }],
    ['3--7', { from: 3, to: 7 }],
    ['pp. 3-7', { from: 3, to: 7 }],
    ['pp 3-7', { from: 3, to: 7 }],
    ['p. 3', { from: 3, to: 3 }],
    ['page 3', { from: 3, to: 3 }],
    ['pages 3 to 7', { from: 3, to: 7 }],
    ['3 to 7', { from: 3, to: 7 }],
    [' 3 - 7 ', { from: 3, to: 7 }],
    ['pp. 3-7.', { from: 3, to: 7 }],
  ] as Array<[string | number, { from: number; to: number }]>)('reads %j', (input, expected) => {
    expect(parseLoosePageRange(input)).toEqual(expected);
  });

  it.each([['abc'], ['3,5'], ['0'], ['7-3'], ['-3'], [0], [2.5], [-1], ['all'], ['3-']])('refuses %j', (input) => {
    expect(parseLoosePageRange(input as string | number)).toBeUndefined();
  });

  it('refuses nonsense before resolving or downloading anything', async () => {
    const c = ctx({ files: { ATT01: PDF_BYTES } });
    const res = await getFulltext.handler({ item_key: 'PARENT01', page_range: 'the methods section' }, c);
    expect(res.isError).toBe(true);
    expect(kindOf(res)).toBe('bad_page_range');
    expect(textOf(res)).toContain('"pp. 3-7"');
    expect(c.router.getItem).not.toHaveBeenCalled();
    expect(c.router.getFullText).not.toHaveBeenCalled();
    expect(c.web.downloadFileBytes).not.toHaveBeenCalled();
  });

  it('takes a plain number and echoes the span as a string', async () => {
    const c = ctx({ files: { ATT01: PDF_BYTES } });
    const res = await getFulltext.handler({ item_key: 'PARENT01', page_range: 1 }, c);
    const sc = res.structuredContent as any;
    expect(sc.mode).toBe('page_range');
    expect(sc.page_range).toBe('1');
    expect(sc.text).toContain('Hello PDF');
  });

  it('takes "pp. 1-1" as written in a citation', async () => {
    const c = ctx({ files: { ATT01: PDF_BYTES } });
    const res = await getFulltext.handler({ item_key: 'PARENT01', page_range: 'pp. 1-1' }, c);
    expect((res.structuredContent as any).page_range).toBe('1');
  });

  it('treats an empty page_range as no page_range', async () => {
    const c = ctx({ files: { ATT01: PDF_BYTES } });
    const res = await getFulltext.handler({ item_key: 'PARENT01', page_range: '' }, c);
    expect((res.structuredContent as any).mode).toBe('document');
  });

  it('accepts a string or a number in its input schema', () => {
    const shape = getFulltext.inputSchema.page_range!;
    expect(shape.safeParse(3).success).toBe(true);
    expect(shape.safeParse('3-7').success).toBe(true);
  });
});

describe('max_chars and max_passages are clamped, not refused', () => {
  const INDEXED = { ATT01: 'Coral reef bleaching. '.repeat(2000) };

  it('raises a max_chars below the floor and says so', async () => {
    const res = await getFulltext.handler({ item_key: 'PARENT01', max_chars: 100 }, ctx({ indexed: INDEXED }));
    const sc = res.structuredContent as any;
    expect(res.isError).toBeFalsy();
    expect(sc.text.length).toBe(500);
    expect(sc.notice).toContain('max_chars 100 is outside 500 to 100000, so 500 was used.');
    expect(textOf(res).split('\n')[0]).toContain('max_chars 100');
  });

  it('lowers a max_chars above the ceiling', async () => {
    const res = await getFulltext.handler({ item_key: 'PARENT01', max_chars: 5_000_000 }, ctx({ indexed: INDEXED }));
    const sc = res.structuredContent as any;
    expect(sc.text.length).toBe(INDEXED.ATT01.length > 100_000 ? 100_000 : INDEXED.ATT01.length);
    expect(sc.notice).toContain('so 100000 was used');
  });

  it('lowers max_passages to 20 and says so', async () => {
    const res = await getFulltext.handler(
      { item_key: 'PARENT01', query: 'bleaching', max_passages: 50, max_chars: 100_000 },
      ctx({ indexed: INDEXED }),
    );
    const sc = res.structuredContent as any;
    expect(sc.passages.length).toBeLessThanOrEqual(20);
    expect(sc.notice).toContain('max_passages 50 is outside 1 to 20, so 20 was used.');
  });

  it('says nothing when the values are in range', async () => {
    const res = await getFulltext.handler({ item_key: 'PARENT01', max_chars: 600 }, ctx({ indexed: INDEXED }));
    expect((res.structuredContent as any).notice ?? '').not.toContain('outside');
  });

  it('advertises no hard bounds, so an out-of-range value reaches the handler', () => {
    expect(getFulltext.inputSchema.max_chars!.safeParse(100).success).toBe(true);
    expect(getFulltext.inputSchema.max_passages!.safeParse(50).success).toBe(true);
  });
});
