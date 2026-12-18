import { describe, it, expect, vi } from 'vitest';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import indexTool from '../../src/tools/index-tool.js';
import semanticSearch from '../../src/tools/semantic-search.js';
import { FAILURE_KIND } from '../../src/registry/registry.js';
import { LibraryRouter } from '../../src/router/library-router.js';
import { loadConfig } from '../../src/config.js';
import { MemorySearchIndex, type SearchIndex } from '../../src/features/search/index-manager.js';
import { FakeEmbeddingProvider } from '../../src/features/search/embeddings.js';

/**
 * An empty index now answers with a keyword search of the library (`fallback:"keyword"`),
 * which is one listing WITH the query's words. A build pages the library without them, so
 * this is what "started no crawl" means now.
 */
function expectOnlyKeywordSearches(listItems: { mock: { calls: unknown[][] } }): void {
  for (const call of listItems.mock.calls) expect(JSON.stringify(call)).toMatch(/"q":"/);
}

const sampleItems = [
  { key: 'A', data: { itemType: 'journalArticle', title: 'Neural networks', abstractNote: 'deep learning' } },
  { key: 'B', data: { itemType: 'book', title: 'Gardening', abstractNote: 'tomatoes' } },
];

function makeCtx(search: SearchIndex): any {
  const web = {
    listItems: vi.fn(async () => ({ data: sampleItems, totalResults: 2, lastModifiedVersion: 1 })),
  };
  // No desktop app in reach here, so the router pages the cloud Web API.
  const config = loadConfig({ ZOTEUS_LOCAL: 'off' } as any);
  const capabilities = {
    cloud: { userID: 19552201, username: 'oscardvs', access: {} } as any,
    localApi: false,
    localGroupIds: [],
  };
  return {
    config: { ...config, dataDir: join(tmpdir(), `zoteus-idx-${process.pid}`) },
    capabilities,
    router: new LibraryRouter({ config, capabilities, web: web as any }),
    web,
    search,
    searchIndexPath: join(tmpdir(), `zoteus-idx-${process.pid}-${Math.random().toString(36).slice(2)}.json`),
    logger: { debug() {}, info() {}, warn() {}, error() {} },
  };
}

/** Poll the status action until the background build leaves the "building" state. */
async function pollUntilSettled(ctx: any, attempts = 100): Promise<any> {
  let status;
  for (let i = 0; i < attempts; i++) {
    status = await indexTool.handler({ action: 'status' }, ctx);
    if (status.structuredContent?.state !== 'building') return status;
    await new Promise((r) => setTimeout(r, 5));
  }
  return status;
}

describe('zotero_index', () => {
  it('builds the index from the library and reports status', async () => {
    const search = new MemorySearchIndex({ embedder: new FakeEmbeddingProvider() });
    const ctx = makeCtx(search);
    const res = await indexTool.handler({ action: 'build' }, ctx);
    expect(ctx.web.listItems).toHaveBeenCalled();
    // build is asynchronous now: it starts a background job and returns immediately.
    expect(res.structuredContent?.state).toBe('building');
    const status = await pollUntilSettled(ctx);
    expect(status.structuredContent?.state).toBe('done');
    expect(status.structuredContent?.items).toBe(2);
  });
});

describe('zotero_semantic_search', () => {
  it('does not auto-build an empty index while it is paused', async () => {
    const search = new MemorySearchIndex({ embedder: null });
    await search.setPaused(true);
    const ctx = makeCtx(search);
    const res = await semanticSearch.handler({ q: 'anything' }, ctx);
    expect(res.isError).toBeUndefined();
    expect((res.structuredContent as any)?.fallback).toBe('keyword');
    expect(res.structuredContent?.paused).toBe(true);
    expect(res.structuredContent?.autoBuild).toBe(false);
    expect(res.content[0].text).toMatch(/paused.*resume/i);
    expectOnlyKeywordSearches(ctx.web.listItems as any);
  });

  it('never builds on first use: an empty index gets the zotero_index call, auto_build or not', async () => {
    // The tool is annotated read-only, so clients run it without asking, and a first-use
    // build is a crawl of the whole library that writes an index. `auto_build` is retired:
    // still accepted, and it changes nothing.
    for (const args of [{ q: 'anything' }, { q: 'anything', auto_build: true }]) {
      const search = new MemorySearchIndex({ embedder: null });
      const ctx = makeCtx(search);
      const res = await semanticSearch.handler(args, ctx);
      expect(res.isError).toBeUndefined();
    expect((res.structuredContent as any)?.fallback).toBe('keyword');
      expect(res.structuredContent?.autoBuild).toBe(false);
      expect(res.content[0].text).toContain('Run zotero_index action:"build" first');
      expectOnlyKeywordSearches(ctx.web.listItems as any);
      expect(search.isBuilding).toBe(false);
      expect(search.isEmpty).toBe(true);
      // An SDK client validates structuredContent against the output schema even on an
      // error, and replaces the whole answer with a schema error when it does not fit.
      expect(semanticSearch.outputSchema!.safeParse(res.structuredContent).success).toBe(true);
    }
  });

  it('answers an empty index with keyword matches, labelled as such, and still names the build', async () => {
    const ctx = makeCtx(new MemorySearchIndex({ embedder: null }));
    const res = await semanticSearch.handler({ q: 'neural networks' }, ctx);
    expect(res.isError).toBeUndefined();
    const sc = res.structuredContent as any;
    expect(sc.fallback).toBe('keyword');
    expect(sc.fallbackReason).toBe('index_empty');
    expect(sc.hits.map((h: any) => h.itemKey)).toEqual(['A', 'B']);
    expect(sc.hits[0]).toMatchObject({ title: 'Neural networks', score: 1 });
    expect(res.content[0].text).toContain('Run zotero_index action:"build" first');
    expect(res.content[0].text).toContain('not a search by meaning');
    expect(semanticSearch.outputSchema!.safeParse(sc).success).toBe(true);
  });

  it('keeps the refusal, with its cause recorded, when the keyword search fails too', async () => {
    const ctx = makeCtx(new MemorySearchIndex({ embedder: null }));
    ctx.web.listItems = vi.fn(async () => {
      throw new Error('Zotero is unreachable');
    });
    const res = await semanticSearch.handler({ q: 'anything' }, ctx);
    expect(res.isError).toBe(true);
    expect(res.structuredContent?.hits).toEqual([]);
    expect((res as any)[FAILURE_KIND]).toBe('index_empty');
  });

  it('answers once zotero_index has built the index it named', async () => {
    const ctx = makeCtx(new MemorySearchIndex({ embedder: null }));
    await indexTool.handler({ action: 'build' }, ctx);
    await pollUntilSettled(ctx);
    const res = await semanticSearch.handler({ q: 'anything' }, ctx);
    expect(res.isError).toBeUndefined();
    expect(Array.isArray(res.structuredContent?.hits)).toBe(true);
  });

  it('reports progress instead of double-building when a build is already running', async () => {
    const ctx = makeCtx(new MemorySearchIndex({ embedder: null }));
    await indexTool.handler({ action: 'build' }, ctx); // start one first
    const res = await semanticSearch.handler({ q: 'anything' }, ctx);
    expect(res.isError).toBeUndefined();
    expect((res.structuredContent as any)?.fallback).toBe('keyword');
    expect(res.content[0].text).toMatch(/being built right now|status/i);
    await pollUntilSettled(ctx);
  });

  it('returns a plain actionable error (and no build) with auto_build:false', async () => {
    const ctx = makeCtx(new MemorySearchIndex({ embedder: null }));
    const res = await semanticSearch.handler({ q: 'anything', auto_build: false }, ctx);
    expect(res.isError).toBeUndefined();
    expect((res.structuredContent as any)?.fallback).toBe('keyword');
    expect(res.content[0].text).toMatch(/zotero_index/);
    expect(res.content[0].text).toMatch(/build/);
    expectOnlyKeywordSearches(ctx.web.listItems as any);
  });

  it('returns ranked hits once built', async () => {
    const search = new MemorySearchIndex({ embedder: new FakeEmbeddingProvider() });
    await search.build(sampleItems);
    const res = await semanticSearch.handler({ q: 'deep learning', limit: 1 }, makeCtx(search));
    expect(res.isError).toBeUndefined();
    expect((res.structuredContent?.hits as any[])[0].itemKey).toBe('A');
  });
});
