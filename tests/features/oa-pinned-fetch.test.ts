import { afterEach, describe, expect, it, vi } from 'vitest';
import { EventEmitter } from 'node:events';
import { PassThrough } from 'node:stream';
import { request } from 'node:https';
import type { RequestOptions } from 'node:https';
import { RateLimitedFetcher } from '../../src/api/http.js';
import { DOWNLOAD_USER_AGENT, OaFetchError, fetchOaPdf, setOaHostLookup } from '../../src/features/oa/fetch.js';
import { pinnedHttpsFetch } from '../../src/features/oa/pinned-fetch.js';

vi.mock('node:https', () => ({ request: vi.fn() }));

const PDF = Buffer.from('%PDF-1.7\nfixture');

/**
 * One scripted answer per connection attempt. `refuse` names a socket or TLS error code
 * the attempt fails with before any response, the way a dead address or a bad certificate
 * does; the others describe the response the attempt gets.
 *
 * A real client response carries its request as `res.req`, and Node's stream destroyer
 * routes a destroy through `req.abort()`, which dumps the response's 'data' listeners. The
 * shim below gives the mock that shape. `plainResponse` leaves it off: the response is then
 * a bare Readable whose destroy removes nothing, so a buffered body still drains into
 * whatever listener is attached, and the adapter has to hold on its own rather than by
 * courtesy of the destroyer's heuristics.
 */
function transport(
  replies: Array<{ status?: number; headers?: string[]; body?: Buffer; stall?: boolean; refuse?: string; plainResponse?: boolean }>,
) {
  const calls: RequestOptions[] = [];
  vi.mocked(request).mockImplementation(((opts: RequestOptions, callback: (res: unknown) => void) => {
    calls.push(opts);
    const reply = replies[calls.length - 1]!;
    const res = Object.assign(new PassThrough(), {
      statusCode: reply.status ?? 200,
      rawHeaders: reply.headers ?? ['content-type', 'application/pdf'],
    });
    const req = Object.assign(new EventEmitter(), {
      end: () => {
        if (reply.refuse) {
          // Node reports connection failures asynchronously; so does this.
          process.nextTick(() => req.emit('error', Object.assign(new Error(`connect ${reply.refuse}`), { code: reply.refuse })));
          return;
        }
        callback(res);
        if (!reply.stall) res.end(reply.body ?? PDF);
      },
      setHeader: () => {},
      abort: () => {
        res.removeAllListeners('data');
        res.resume();
      },
    });
    if (!reply.plainResponse) Object.assign(res, { req });
    return req;
  }) as any);
  const defaultFetch = vi.fn(async () => { throw new Error('Unpinned fetch must never be used'); });
  return { calls, defaultFetch, ctx: { fetcher: new RateLimitedFetcher({ fetchImpl: defaultFetch }) } };
}

afterEach(() => {
  setOaHostLookup(null);
  vi.clearAllMocks();
});

describe('OA connections pin validated addresses', () => {
  it('connects to the vetted IP after a DNS change and retains hostname authentication', async () => {
    const lookup = vi.fn().mockResolvedValueOnce(['93.184.216.34']).mockResolvedValue(['127.0.0.1']);
    setOaHostLookup(lookup);
    const { ctx, calls, defaultFetch } = transport([{}]);
    const result = await fetchOaPdf(ctx, 'https://repo.example:8443/paper.pdf?download=1');
    expect(Buffer.from(result.bytes)).toEqual(PDF);
    expect(lookup).toHaveBeenCalledTimes(1);
    expect(defaultFetch).not.toHaveBeenCalled();
    expect(calls[0]).toMatchObject({
      hostname: '93.184.216.34', port: '8443', servername: 'repo.example',
      path: '/paper.pdf?download=1', rejectUnauthorized: true, agent: false,
      // node's https.request adds no User-Agent of its own, so this one is the only one sent.
      headers: { host: 'repo.example:8443', 'accept-encoding': 'identity', 'user-agent': DOWNLOAD_USER_AGENT },
    });
    const verify = calls[0]!.checkServerIdentity!;
    expect(verify('93.184.216.34', { subjectaltname: 'DNS:repo.example' } as any)).toBeUndefined();
    expect(verify('93.184.216.34', { subjectaltname: 'DNS:attacker.example' } as any)).toBeInstanceOf(Error);
  });

  it('validates and pins each redirected hostname separately', async () => {
    const lookup = vi.fn(async (host: string) => host === 'repo.example' ? ['93.184.216.34'] : ['93.184.216.35']);
    setOaHostLookup(lookup);
    const { ctx, calls } = transport([
      { status: 302, headers: ['location', 'https://cdn.example/paper.pdf'] },
      {},
    ]);
    const result = await fetchOaPdf(ctx, 'https://repo.example/paper.pdf');
    expect(result.url).toBe('https://cdn.example/paper.pdf');
    expect(calls.map((call) => [call.hostname, call.servername])).toEqual([
      ['93.184.216.34', 'repo.example'], ['93.184.216.35', 'cdn.example'],
    ]);
  });

  it('retains the streaming byte ceiling with the pinned transport', async () => {
    setOaHostLookup(async () => ['93.184.216.34']);
    const { ctx } = transport([{}]);
    await expect(fetchOaPdf(ctx, 'https://repo.example/paper.pdf', { maxBytes: 3 })).rejects.toThrow(/larger than/);
  });

  it('retains the body idle timeout with the pinned transport', async () => {
    setOaHostLookup(async () => ['93.184.216.34']);
    const { ctx } = transport([{ stall: true }]);
    await expect(fetchOaPdf(ctx, 'https://repo.example/paper.pdf', { deadlineMs: 500, idleMs: 20 })).rejects.toThrow(/stopped arriving/);
  });
});

describe('OA connections try every vetted address before giving up', () => {
  /**
   * A dual-stack host whose lookup lists an AAAA first on a v4-only box, or one dead A
   * record among the several a repository publishes (zenodo.org has six): the first address
   * refusing is a reason to try the next one the guard already validated, not to fail.
   */
  it('moves to the next address when the first refuses the connection', async () => {
    setOaHostLookup(async () => ['2606:2800:220:1:248:1893:25c8:1946', '93.184.216.34']);
    const { ctx, calls } = transport([{ refuse: 'ENETUNREACH' }, {}]);
    const result = await fetchOaPdf(ctx, 'https://repo.example/paper.pdf');
    expect(Buffer.from(result.bytes)).toEqual(PDF);
    expect(calls.map((call) => call.hostname)).toEqual(['2606:2800:220:1:248:1893:25c8:1946', '93.184.216.34']);
    // Each attempt still authenticates the original host, not the address.
    expect(calls.map((call) => call.servername)).toEqual(['repo.example', 'repo.example']);
  });

  it('wraps the last failure in the promised sentence once every address has been tried', async () => {
    setOaHostLookup(async () => ['93.184.216.34', '93.184.216.35']);
    const { ctx, calls } = transport([{ refuse: 'ENETUNREACH' }, { refuse: 'CERT_HAS_EXPIRED' }]);
    const err = await fetchOaPdf(ctx, 'https://repo.example/paper.pdf').then(() => null, (e: unknown) => e);
    // The tool catches OaFetchError and prints its message; anything else surfaces as a
    // bare socket error, which is the failure this exists to prevent.
    expect(err).toBeInstanceOf(OaFetchError);
    expect((err as Error).message).toMatch(/repo\.example/);
    expect((err as Error).message).toMatch(/CERT_HAS_EXPIRED/);
    expect((err as Error).message).toMatch(/all 2 of its addresses were tried/);
    expect((err as Error).message).toMatch(/attach the file with `path`/);
    expect(calls).toHaveLength(2);
  });
});

/**
 * Every uncaught exception raised while `run` executes and settles, without letting it
 * take the process (or the suite) down. Vitest records these too, so a test that trips one
 * fails twice over: here, and as an unhandled error at the end of the run.
 */
async function uncaughtDuring(run: () => Promise<void>): Promise<unknown[]> {
  const seen: unknown[] = [];
  const record = (e: unknown) => seen.push(e);
  process.on('uncaughtException', record);
  try {
    await run();
    // The drain that used to crash is a process.nextTick scheduled from a promise
    // continuation; a few turns of the event loop is more than enough for it to have run.
    for (let i = 0; i < 3; i++) await new Promise((r) => setImmediate(r));
  } finally {
    process.off('uncaughtException', record);
  }
  return seen;
}

describe('the pinned transport never enqueues into a controller the consumer has closed', () => {
  /**
   * The sequence that took the whole test run down with `Readable.toWeb`: the socket has
   * already buffered the body when the Response is handed over, the consumer cancels the
   * body from a promise continuation (what `fetchOaPdf` does on every non-2xx answer, and
   * what `readCapped` does on an oversized content-length), and the drain that `toWeb`'s
   * first pull scheduled then lands on a closed controller inside an event emitter, where
   * nothing catches it.
   */
  it('drops the buffered body after a cancel instead of throwing inside the event loop', async () => {
    transport([{ status: 404, body: Buffer.from('not here'), plainResponse: true }]);
    const fetch = pinnedHttpsFetch(['93.184.216.34']);
    const errors = await uncaughtDuring(async () => {
      const res = await fetch('https://repo.example/paper.pdf');
      expect(res.status).toBe(404);
      expect(res.body).not.toBeNull();
      await Promise.resolve().then(() => res.body!.cancel());
    });
    expect(errors).toEqual([]);
  });

  it('hands a redirect over with no body at all, since the caller only reads its Location', async () => {
    transport([{ status: 302, headers: ['location', 'https://cdn.example/paper.pdf'], body: Buffer.from('moved'), plainResponse: true }]);
    const fetch = pinnedHttpsFetch(['93.184.216.34']);
    const errors = await uncaughtDuring(async () => {
      const res = await fetch('https://repo.example/paper.pdf');
      expect(res.status).toBe(302);
      expect(res.headers.get('location')).toBe('https://cdn.example/paper.pdf');
      expect(res.body).toBeNull();
    });
    expect(errors).toEqual([]);
  });

  it('still streams an ordinary body to the end', async () => {
    transport([{ status: 200, body: PDF }]);
    const fetch = pinnedHttpsFetch(['93.184.216.34']);
    const errors = await uncaughtDuring(async () => {
      const res = await fetch('https://repo.example/paper.pdf');
      expect(Buffer.from(await res.arrayBuffer())).toEqual(PDF);
    });
    expect(errors).toEqual([]);
  });
});
