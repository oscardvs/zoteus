import { readFileSync } from 'node:fs';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { loadConfig } from '../../src/config.js';
import { createEmbeddingProvider } from '../../src/features/search/embeddings.js';

const manifest = JSON.parse(readFileSync('mcpb/manifest.json', 'utf8'));
const env = manifest.server.mcp_config.env;

afterEach(() => {
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
});

describe.each([
  { name: 'openai', title: 'OpenAI API Key', variable: 'OPENAI_API_KEY', header: 'authorization' },
  { name: 'gemini', title: 'Gemini API Key', variable: 'GEMINI_API_KEY', header: 'x-goog-api-key' },
])('desktop embeddings with $name (#146)', ({ name, title, variable, header }) => {
  const field = name + '_api_key';
  const reference = '${user_config.' + field + '}';
  const config = loadConfig({ ZOTEUS_EMBEDDINGS: name, ZOTEUS_DIST: 'mcpb' });

  it('exposes an optional, sensitive field with no default in the bundle', () => {
    expect(manifest.user_config[field]).toMatchObject({
      type: 'string',
      title,
      sensitive: true,
      required: false,
    });
    expect(manifest.user_config[field]).not.toHaveProperty('default');
    expect(env[variable]).toBe(reference);
  });

  it('treats an unfilled field as missing and names the setting in the status hint', () => {
    for (const empty of [reference, '', '  ', 'undefined', 'null']) {
      vi.stubEnv(variable, empty);
      const selection = createEmbeddingProvider(config);
      expect(selection.provider).toBeNull();
      expect(selection.unavailable).toContain(title);
      expect(selection.unavailable).toContain(variable);
    }
  });

  it('only sends the selected key to its provider', async () => {
    const keys: Record<string, string> = {
      openai_api_key: 'test-openai',
      gemini_api_key: 'test-gemini',
    };
    for (const key of ['OPENAI_API_KEY', 'GEMINI_API_KEY']) {
      const match = /^\$\{user_config\.(\w+)\}$/.exec(env[key]);
      expect(match).toBeTruthy();
      vi.stubEnv(key, keys[match![1]!]!);
    }
    const request = vi.fn(async (_url: string, _init: RequestInit) =>
      Response.json({ data: [{ embedding: [1] }], embeddings: [{ values: [1] }] }),
    );
    vi.stubGlobal('fetch', request);
    const { provider } = createEmbeddingProvider(config);
    expect(await provider?.embed(['sample'])).toEqual([[1]]);
    const [url, init] = request.mock.calls[0]!;
    expect(new Headers(init.headers).get(header)).toBe(
      (name === 'openai' ? 'Bearer ' : '') + keys[field],
    );
    expect(JSON.stringify([url, init])).not.toContain(
      name === 'openai' ? 'test-gemini' : 'test-openai',
    );
    expect(url).not.toContain(keys[field]!);
  });
});
