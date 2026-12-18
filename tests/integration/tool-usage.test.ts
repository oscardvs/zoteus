import { describe, it, expect, vi } from 'vitest';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { registerAllTools, withFailureKind, type AnyToolDefinition, type ToolContext } from '../../src/registry/registry.js';
import { createMetrics } from '../../src/lib/metrics.js';
import { tools } from '../../src/tools/index.js';
import type { UsageEvent, UsageRecorder } from '../../src/lib/usage/event.js';

/** The narrowest context zotero_search_items needs, plus the telemetry under test. */
function harness(searchItems: () => Promise<unknown>) {
  const events: UsageEvent[] = [];
  const usage: UsageRecorder = {
    record: (e) => events.push(e),
    flush: async () => {},
    close: async () => {},
  };
  const metrics = createMetrics();
  const cloud = { userID: 19552201, username: 'oscardvs', access: { user: { write: true } } };
  const ctx: ToolContext = {
    config: { local: 'off', libraryType: 'user' } as any,
    remoteCaller: false,
    capabilities: { cloud: cloud as any, localApi: false, localGroupIds: [] },
    router: {
      whoami: () => cloud,
      defaultLibrary: () => ({ type: 'user', id: 19552201 }),
      searchItems: vi.fn(searchItems),
    } as any,
    schema: {} as any,
    web: {} as any,
    styles: {} as any,
    translation: {} as any,
    search: {} as any,
    scholar: {} as any,
    fetcher: {} as any,
    searchIndexPath: '/tmp/unused-index.json',
    reopenSearchIndex: async () => ({}) as any,
    logger: { debug() {}, info() {}, warn() {}, error() {} },
    zoteroUserId: 19552201,
    metrics,
    usage,
  };
  return { ctx, events, metrics };
}

async function connect(ctx: ToolContext) {
  const server = new McpServer(
    { name: 'zoteus-test', version: '0.0.0' },
    { capabilities: { tools: {} } },
  );
  registerAllTools(server, tools, ctx);
  const [clientT, serverT] = InMemoryTransport.createLinkedPair();
  const client = new Client({ name: 'test', version: '0.0.0' });
  await Promise.all([server.connect(serverT), client.connect(clientT)]);
  return client;
}

const ONE_HIT = async () => ({
  data: [
    { key: 'ABCD1234', version: 1, data: { itemType: 'journalArticle', title: 'Deep Learning' } },
  ],
  totalResults: 1,
  lastModifiedVersion: 1,
});

describe('tool call instrumentation', () => {
  it('records a successful call without recording what was searched for', async () => {
    const { ctx, events, metrics } = harness(ONE_HIT);
    const client = await connect(ctx);
    await client.callTool({
      name: 'zotero_search_items',
      arguments: { q: 'meningococcal vaccination uptake', limit: 5, top: true },
    });

    expect(events).toHaveLength(1);
    expect(events[0]).toMatchObject({
      kind: 'tool',
      name: 'zotero_search_items',
      ok: true,
      userId: 19552201,
    });
    expect(events[0]!.ms).toBeGreaterThanOrEqual(0);
    // The shape says which arguments were used and how big they were; the query itself is
    // nowhere in the record, which is the property the whole design turns on.
    expect(JSON.parse(events[0]!.shape!)).toEqual({ q: 'string(32)', limit: 'number', top: true });
    expect(JSON.stringify(events)).not.toContain('meningococcal');

    expect(metrics.snapshot()['tool_calls_total{outcome="ok",tool="zotero_search_items"}']).toBe(1);
    expect(metrics.snapshot()['tool_duration_ms_count{tool="zotero_search_items"}']).toBe(1);
  }, 20_000);

  it('classifies a thrown Zotero error by status, with no message in the record', async () => {
    const { ctx, events, metrics } = harness(async () => {
      throw Object.assign(new Error('Access denied for library 19552201'), { status: 403 });
    });
    const client = await connect(ctx);
    const res = await client.callTool({ name: 'zotero_search_items', arguments: { q: 'x' } });

    expect((res as { isError?: boolean }).isError).toBe(true);
    expect(events[0]).toMatchObject({ ok: false, errorKind: 'zotero_4xx' });
    expect(JSON.stringify(events)).not.toContain('Access denied');
    expect(metrics.snapshot()['tool_calls_total{outcome="error",tool="zotero_search_items"}']).toBe(
      1,
    );
  }, 20_000);

  it('records why a tool reported failure, and keeps the code off the wire', async () => {
    const { ctx, events } = harness(ONE_HIT);
    const refusing: AnyToolDefinition = {
      name: 'zotero_test_refusal',
      title: 'Refuses',
      description: 'Test tool that always refuses.',
      inputSchema: {},
      annotations: { readOnlyHint: true },
      handler: async () => withFailureKind({ content: [{ type: 'text', text: 'Nothing to do.' }], isError: true }, 'nothing_to_do'),
    };
    const server = new McpServer({ name: 'zoteus-test', version: '0.0.0' }, { capabilities: { tools: {} } });
    registerAllTools(server, [refusing], ctx);
    const [clientT, serverT] = InMemoryTransport.createLinkedPair();
    const client = new Client({ name: 'test', version: '0.0.0' });
    await Promise.all([server.connect(serverT), client.connect(clientT)]);

    const res = await client.callTool({ name: 'zotero_test_refusal', arguments: {} });
    expect((res as { isError?: boolean }).isError).toBe(true);
    expect(events[0]).toMatchObject({ ok: false, errorKind: 'tool_error:nothing_to_do' });
    expect(JSON.stringify(res)).not.toContain('nothing_to_do');
  }, 20_000);
});

describe('zotero_attach_file as a client sees it', () => {
  // ChatGPT passes a file the user uploaded to the arguments `openai/fileParams` names, as
  // {download_url, file_id, mime_type?, file_name?}. The descriptor has to say exactly that.
  it('advertises `file` as the upload parameter, with the shape ChatGPT fills in', async () => {
    const { ctx } = harness(ONE_HIT);
    const client = await connect(ctx);
    const { tools: listed } = await client.listTools();
    const attach = listed.find((t) => t.name === 'zotero_attach_file')!;
    const file = (attach.inputSchema.properties as Record<string, any>).file;
    expect(file.type).toBe('object');
    expect(Object.keys(file.properties).sort()).toEqual(['download_url', 'file_id', 'file_name', 'mime_type']);
    expect(file.required).toEqual(['download_url', 'file_id']);
    expect(attach.inputSchema.required ?? []).not.toContain('file');
    expect(attach._meta).toEqual({ 'openai/fileParams': ['file'] });
    // Only a tool that declares _meta carries one; every other descriptor is as it was.
    expect(listed.filter((t) => t._meta).map((t) => t.name)).toEqual(['zotero_attach_file']);
  }, 20_000);

  it('returns "nothing to attach" as a result the SDK accepts, and a refusal with its cause logged', async () => {
    const { ctx, events, metrics } = harness(ONE_HIT);
    ctx.config = { ...ctx.config, oaFetch: true } as any;
    Object.assign(ctx.router, {
      getItem: vi.fn(async () => ({ key: 'ITEM1', data: { itemType: 'journalArticle', DOI: '10.1038/nature14539' } })),
      getItemChildren: vi.fn(async () => ({ data: [], totalResults: 0, lastModifiedVersion: 1 })),
    });
    ctx.scholar = { openAccess: vi.fn(async () => ({ pdf: null, isOa: false })) } as any;
    const client = await connect(ctx);
    // listTools first, so the client holds the output schema and validates against it too.
    await client.listTools();

    const res = (await client.callTool({
      name: 'zotero_attach_file',
      arguments: { parent: 'ITEM1', find_oa: true },
    })) as { isError?: boolean; structuredContent?: Record<string, unknown> };
    expect(res.isError).toBeFalsy();
    expect(res.structuredContent).toMatchObject({ outcome: 'no_oa_copy', parent: 'ITEM1' });
    expect(events[0]).toMatchObject({ name: 'zotero_attach_file', ok: true });

    const refused = (await client.callTool({ name: 'zotero_attach_file', arguments: { parent: 'ITEM1' } })) as {
      isError?: boolean;
    };
    expect(refused.isError).toBe(true);
    expect(events[1]).toMatchObject({ ok: false, errorKind: 'tool_error:missing_source' });
    expect(metrics.snapshot()['tool_calls_total{outcome="ok",tool="zotero_attach_file"}']).toBe(1);
    expect(metrics.snapshot()['tool_calls_total{outcome="error",tool="zotero_attach_file"}']).toBe(1);
  }, 20_000);
});
