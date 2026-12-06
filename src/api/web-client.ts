import { randomBytes } from 'node:crypto';
import { RateLimitedFetcher } from './http.js';
import { ZoteroApiError, actionableMessage, type RequestContext } from './errors.js';
import type { Logger } from '../lib/logger.js';

export interface LibraryRef {
  type: 'user' | 'group';
  id: number;
}

export interface KeyInfo {
  key?: string;
  userID: number;
  username: string;
  displayName?: string;
  access: Record<string, unknown>;
}

export interface ListResult<T = any> {
  data: T[];
  totalResults: number;
  lastModifiedVersion: number;
  /**
   * Set only when the search ran in a different quick-search mode than it was asked for:
   * the cloud has no `fields` mode, so the router answers one there with `everything`
   * (#127).
   */
  qmode?: QuickSearchMode;
}

/**
 * Zotero's quick-search modes, the `quicksearch-<mode>` conditions of its own search box.
 * The Web API documents and accepts the first two and answers 400 to `fields`; the desktop
 * local API passes any mode straight into the condition, so it takes all three (#127).
 */
export type QuickSearchMode = 'titleCreatorYear' | 'fields' | 'everything';

/** A `?format=versions` response: object keys mapped to their versions, plus the headers. */
export interface VersionsResult {
  versions: Record<string, number>;
  totalResults: number;
  lastModifiedVersion: number;
}

export interface WriteResult {
  successful: Array<{ index: number; key: string; version?: number }>;
  unchanged: string[];
  failed: Array<{ index: number; key?: string; code: number; message: string }>;
  newLibraryVersion: number;
}

/**
 * The object types a cloud write produces that BOTH APIs address by key, so a write of one
 * can be looked for on the desktop app afterwards. Tags are absent on purpose: they have no
 * per-key endpoint, and a tag write always rewrites the items carrying it anyway.
 */
export type WrittenObjectType = 'items' | 'collections' | 'searches';

/**
 * Told about every write this client makes: which library, which objects, and whether they
 * were removed rather than written.
 *
 * `removed` matters because it inverts what "the desktop has caught up" means: for a write
 * the desktop catches up by GAINING the object, for a delete by losing it.
 */
export type WriteObserver = (
  lib: LibraryRef,
  type: WrittenObjectType,
  keys: string[],
  removed: boolean,
) => void;

export interface ItemQuery {
  q?: string;
  qmode?: QuickSearchMode;
  /** Zotero's filter syntax; several values are ANDed, as repeated parameters. */
  itemType?: string | string[];
  /**
   * Comma-separated item keys, at most 50 (both APIs). The one way to look items up in
   * bulk without a request each: the search index resolves annotated attachments to their
   * parent items this way.
   */
  itemKey?: string;
  tag?: string | string[];
  sort?: string;
  direction?: 'asc' | 'desc';
  limit?: number;
  start?: number;
  since?: number;
  includeTrashed?: boolean;
  top?: boolean;
  collectionKey?: string;
  include?: string;
  format?: string;
}

export interface WebApiClientOptions {
  apiKey?: string;
  baseUrl?: string;
  fetcher?: RateLimitedFetcher;
  contactEmail?: string;
  logger?: Logger;
}

const DEFAULT_BASE = 'https://api.zotero.org';

/**
 * Budget for moving a file's bytes, as opposed to answering an API question.
 *
 * The fetcher's 25 s default is sized for a JSON request, and it is the right size for
 * one: past it, the message tells the caller to narrow the query. A PDF is not a query.
 * On the cloud path (the only path a group library has for files) a large attachment
 * would routinely exceed 25 s and come back as "narrow the query, lower the limit",
 * advice that fits nothing the caller did. The desktop upload already allows five
 * minutes; this is the same allowance for the cloud one. (#74)
 */
const FILE_TRANSFER = { deadlineMs: 300_000 };

export class WebApiClient {
  private readonly apiKey?: string;
  private readonly baseUrl: string;
  private readonly fetcher: RateLimitedFetcher;
  private readonly contactEmail?: string;

  /**
   * Notified after every write below. Set by whoever wires a context together (server.ts
   * hands it to the router), and deliberately a hook HERE rather than a call in each write
   * tool: a tool that forgot to report its write would silently reintroduce the staleness
   * this exists to close, and nothing would catch it until a user read back an item they
   * had just created and was told it does not exist.
   */
  onWrite?: WriteObserver;

  constructor(opts: WebApiClientOptions = {}) {
    this.apiKey = opts.apiKey;
    this.baseUrl = opts.baseUrl ?? DEFAULT_BASE;
    this.fetcher = opts.fetcher ?? new RateLimitedFetcher({ logger: opts.logger });
    this.contactEmail = opts.contactEmail;
  }

  get hasKey(): boolean {
    return Boolean(this.apiKey);
  }

  /**
   * What a refusal has to know about the request that drew it: the library the URL
   * addressed, whether the method reads or writes, and whether a key was sent at all. See
   * `actionableMessage` for why a 403 cannot be explained without those three.
   *
   * Passed explicitly rather than read back off the Response, so it is the URL this client
   * asked for rather than whatever a redirect left behind.
   */
  private reqCtx(method: string, url: string): RequestContext {
    return { method, url, hasKey: Boolean(this.apiKey) };
  }

  private headers(): Record<string, string> {
    const h: Record<string, string> = { 'Zotero-API-Version': '3' };
    if (this.apiKey) h['Zotero-API-Key'] = this.apiKey;
    h['User-Agent'] = this.contactEmail ? `zoteus (mailto:${this.contactEmail})` : 'zoteus';
    return h;
  }

  private prefix(lib: LibraryRef): string {
    return lib.type === 'user' ? `/users/${lib.id}` : `/groups/${lib.id}`;
  }

  private buildQuery(
    params: Record<string, string | number | boolean | string[] | undefined>,
  ): string {
    const sp = new URLSearchParams();
    for (const [k, v] of Object.entries(params)) {
      if (v === undefined) continue;
      if (Array.isArray(v)) v.forEach((item) => sp.append(k, String(item)));
      else sp.append(k, typeof v === 'boolean' ? (v ? '1' : '0') : String(v));
    }
    const s = sp.toString();
    return s ? `?${s}` : '';
  }

  private async getJson(path: string, query = ''): Promise<{ json: any; headers: Headers }> {
    const url = `${this.baseUrl}${path}${query}`;
    const res = await this.fetcher.fetch(url, { method: 'GET', headers: this.headers() });
    if (!res.ok) {
      const body = await res.text().catch(() => '');
      throw new ZoteroApiError({
        status: res.status,
        message: actionableMessage(res.status, body, res.headers, this.reqCtx('GET', url)),
        retryAfter: numOrUndef(res.headers.get('retry-after')),
        currentVersion: numOrUndef(res.headers.get('last-modified-version')),
        body,
      });
    }
    return { json: await res.json(), headers: res.headers };
  }

  private toListResult<T>(json: T[], headers: Headers): ListResult<T> {
    return {
      data: json,
      totalResults: numOrUndef(headers.get('total-results')) ?? json.length,
      lastModifiedVersion: numOrUndef(headers.get('last-modified-version')) ?? 0,
    };
  }

  async keysCurrent(): Promise<KeyInfo> {
    const { json } = await this.getJson('/keys/current');
    return json as KeyInfo;
  }

  async getSchema(): Promise<any> {
    // The global schema endpoint takes no auth.
    const url = `${this.baseUrl}/schema`;
    const res = await this.fetcher.fetch(url, { method: 'GET' });
    if (!res.ok) {
      const body = await res.text().catch(() => '');
      throw new ZoteroApiError({
        status: res.status,
        message: actionableMessage(res.status, body, res.headers, this.reqCtx('GET', url)),
      });
    }
    return res.json();
  }

  async listItems(lib: LibraryRef, query: ItemQuery = {}): Promise<ListResult> {
    const { top: _top, collectionKey, ...rest } = query;
    const base = collectionKey ? `/collections/${collectionKey}` : '';
    const segment = query.top ? `${base}/items/top` : `${base}/items`;
    const { json, headers } = await this.getJson(
      this.prefix(lib) + segment,
      this.buildQuery(rest as any),
    );
    return this.toListResult(json, headers);
  }

  /**
   * The keys of a listing and nothing else (`format=keys`), in the query's own sort order.
   * The cloud twin of `LocalApiClient.listItemKeys`, and the same bargain: keys only, no
   * item bodies, and no page cap, so one request settles a whole set.
   */
  async listItemKeys(
    lib: LibraryRef,
    query: ItemQuery = {},
  ): Promise<{ keys: string[]; totalResults: number; lastModifiedVersion: number }> {
    const { top: _top, collectionKey, ...rest } = query;
    const base = collectionKey ? `/collections/${collectionKey}` : '';
    const segment = query.top ? `${base}/items/top` : `${base}/items`;
    const { text, headers } = await this.getRaw(
      this.prefix(lib) + segment,
      this.buildQuery({ ...(rest as any), format: 'keys' }),
    );
    const keys = text
      .split('\n')
      .map((line) => line.trim())
      .filter(Boolean);
    return {
      keys,
      totalResults: numOrUndef(headers.get('total-results')) ?? keys.length,
      lastModifiedVersion: numOrUndef(headers.get('last-modified-version')) ?? 0,
    };
  }

  async getItem(
    lib: LibraryRef,
    key: string,
    query: { include?: string; format?: string; style?: string; locale?: string } = {},
  ): Promise<any> {
    const { json } = await this.getJson(this.prefix(lib) + `/items/${key}`, this.buildQuery(query));
    return json;
  }

  async getItemChildren(lib: LibraryRef, key: string, query: ItemQuery = {}): Promise<ListResult> {
    const { json, headers } = await this.getJson(
      this.prefix(lib) + `/items/${key}/children`,
      this.buildQuery(query as any),
    );
    return this.toListResult(json, headers);
  }

  async listCollections(
    lib: LibraryRef,
    query: { top?: boolean; limit?: number; start?: number } = {},
  ): Promise<ListResult> {
    const segment = query.top ? '/collections/top' : '/collections';
    const { top: _t, ...rest } = query;
    const { json, headers } = await this.getJson(
      this.prefix(lib) + segment,
      this.buildQuery(rest as any),
    );
    return this.toListResult(json, headers);
  }

  /** One collection by key (`{ key, version, data, meta }`), or null on 404. */
  async getCollection(lib: LibraryRef, key: string): Promise<any | null> {
    try {
      const { json } = await this.getJson(this.prefix(lib) + `/collections/${encodeURIComponent(key)}`);
      return json;
    } catch (e) {
      if (e instanceof ZoteroApiError && e.status === 404) return null;
      throw e;
    }
  }

  async listTags(
    lib: LibraryRef,
    query: { q?: string; limit?: number; start?: number } = {},
  ): Promise<ListResult> {
    // `sort=title` is not cosmetic. Without an explicit sort, api.zotero.org answers /tags
    // in no particular order and with a `Total-Results` of 0 whatever the library holds
    // (sort=numItems gets 1), measured on 2026-10-01 against a library of 235 tags. Every
    // count was wrong, and zotero_tag_audit, which pages until it has read Total-Results
    // tags, stopped after its first page of 100 on every cloud-served library. Sorted by
    // title the header is the real count, the order is stable across pages, and it is
    // the order the desktop app already answers in, so both backends now agree.
    const { json, headers } = await this.getJson(
      this.prefix(lib) + '/tags',
      this.buildQuery({ sort: 'title', ...query } as any),
    );
    return this.toListResult(json, headers);
  }

  async listSearches(lib: LibraryRef): Promise<ListResult> {
    const { json, headers } = await this.getJson(this.prefix(lib) + '/searches');
    return this.toListResult(json, headers);
  }

  async listGroups(userID: number): Promise<ListResult> {
    const { json, headers } = await this.getJson(`/users/${userID}/groups`);
    return this.toListResult(json, headers);
  }

  private async getRaw(path: string, query = ''): Promise<{ text: string; headers: Headers }> {
    const url = `${this.baseUrl}${path}${query}`;
    const res = await this.fetcher.fetch(url, {
      method: 'GET',
      headers: this.headers(),
    });
    if (!res.ok) {
      const body = await res.text().catch(() => '');
      throw new ZoteroApiError({
        status: res.status,
        message: actionableMessage(res.status, body, res.headers, this.reqCtx('GET', url)),
        body,
      });
    }
    return { text: await res.text(), headers: res.headers };
  }

  /** Export items in a bibliographic format (bibtex/ris/csljson/csv/mods/tei/...). Returns raw text. */
  async exportItems(
    lib: LibraryRef,
    params: { format: string; itemKey?: string[]; collectionKey?: string; q?: string; itemType?: string; limit?: number },
  ): Promise<string> {
    const segment = params.collectionKey ? `/collections/${params.collectionKey}/items` : '/items';
    const query = this.buildQuery({
      format: params.format,
      itemKey: params.itemKey?.join(','),
      q: params.q,
      itemType: params.itemType,
      limit: params.limit ?? 50,
    });
    const { text } = await this.getRaw(this.prefix(lib) + segment, query);
    return text;
  }

  /** Cloud-rendered bibliography (format=bib XHTML) for item keys. Item-only, <=150. */
  async getBibliography(
    lib: LibraryRef,
    itemKeys: string[],
    opts: { style?: string; locale?: string; linkwrap?: boolean } = {},
  ): Promise<string> {
    const query = this.buildQuery({
      itemKey: itemKeys.join(','),
      format: 'bib',
      style: opts.style,
      locale: opts.locale,
      linkwrap: opts.linkwrap ? 1 : undefined,
    });
    const { text } = await this.getRaw(this.prefix(lib) + '/items', query);
    return text;
  }

  // ---- Full text ----

  async getFullText(lib: LibraryRef, key: string): Promise<any | null> {
    try {
      const { json } = await this.getJson(this.prefix(lib) + `/items/${key}/fulltext`);
      return json;
    } catch (e) {
      if (e instanceof ZoteroApiError && e.status === 404) return null;
      throw e;
    }
  }

  /**
   * Store extracted full text for an attachment.
   *
   * Deliberately NOT reported to `onWrite`. Full text is stored beside the attachment
   * rather than in it, so the desktop app's version for that key does not move when it
   * syncs the text down, and there is nothing to watch for: an observer told about this
   * write could never see it arrive, and would pin the library's reads to the cloud for
   * the rest of the process. A stale full-text read is the smaller of the two harms.
   */
  async setFullText(
    lib: LibraryRef,
    key: string,
    body: { content: string; indexedChars?: number; totalChars?: number; indexedPages?: number; totalPages?: number },
  ): Promise<void> {
    const url = `${this.baseUrl}${this.prefix(lib)}/items/${key}/fulltext`;
    const res = await this.fetcher.fetch(url, {
      method: 'PUT',
      headers: { ...this.headers(), 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
    });
    if (!res.ok) {
      const b = await res.text().catch(() => '');
      throw new ZoteroApiError({
        status: res.status,
        message: actionableMessage(res.status, b, res.headers, this.reqCtx('PUT', url)),
        body: b,
      });
    }
  }

  async fullTextSince(lib: LibraryRef, since: number): Promise<Record<string, number>> {
    const { json } = await this.getJson(this.prefix(lib) + '/fulltext', this.buildQuery({ since }));
    return json;
  }

  // ---- Sync delta ----

  async versions(
    lib: LibraryRef,
    type: 'items' | 'collections' | 'searches' | 'tags',
    since?: number,
  ): Promise<Record<string, number>> {
    const { json } = await this.getJson(this.prefix(lib) + `/${type}`, this.buildQuery({ format: 'versions', since }));
    return json;
  }

  /**
   * Item keys mapped to their versions, with the response headers that give the library
   * version and the item count. Cheaper than any item read by a wide margin (keys only, no
   * item bodies), which is what makes it usable as a full census: the search index diffs
   * its own key set against this to find deletions, because `/deleted` is cloud-only and
   * indexing must work off the desktop app too.
   */
  async itemVersions(
    lib: LibraryRef,
    query: { since?: number; top?: boolean; limit?: number; start?: number; itemType?: string } = {},
  ): Promise<VersionsResult> {
    const { top, ...rest } = query;
    const { json, headers } = await this.getJson(
      this.prefix(lib) + (top ? '/items/top' : '/items'),
      this.buildQuery({ ...rest, format: 'versions' }),
    );
    const versions = (json ?? {}) as Record<string, number>;
    return {
      versions,
      totalResults: numOrUndef(headers.get('total-results')) ?? Object.keys(versions).length,
      lastModifiedVersion: numOrUndef(headers.get('last-modified-version')) ?? 0,
    };
  }

  async deleted(lib: LibraryRef, since: number): Promise<Record<string, string[]>> {
    const { json } = await this.getJson(this.prefix(lib) + '/deleted', this.buildQuery({ since }));
    return json;
  }

  // ---- File storage (low-level; orchestrated by api/attachments.ts) ----

  async requestUpload(
    lib: LibraryRef,
    key: string,
    info: { md5: string; filename: string; filesize: number; mtime: number; replaceMd5?: string },
  ): Promise<any> {
    const headers: Record<string, string> = {
      ...this.headers(),
      'Content-Type': 'application/x-www-form-urlencoded',
    };
    if (info.replaceMd5) headers['If-Match'] = info.replaceMd5;
    else headers['If-None-Match'] = '*';
    const body = new URLSearchParams({
      md5: info.md5,
      filename: info.filename,
      filesize: String(info.filesize),
      mtime: String(info.mtime),
    }).toString();
    const url = `${this.baseUrl}${this.prefix(lib)}/items/${key}/file`;
    const res = await this.fetcher.fetch(url, {
      method: 'POST',
      headers,
      body,
    });
    if (!res.ok) {
      const b = await res.text().catch(() => '');
      throw new ZoteroApiError({
        status: res.status,
        message: actionableMessage(res.status, b, res.headers, this.reqCtx('POST', url)),
        body: b,
      });
    }
    return res.json();
  }

  async uploadBytes(url: string, contentType: string, body: Uint8Array): Promise<void> {
    const res = await this.fetcher.fetch(
      url,
      {
        method: 'POST',
        headers: { 'Content-Type': contentType },
        body,
      },
      FILE_TRANSFER,
    );
    if (res.status !== 201 && !res.ok) {
      const b = await res.text().catch(() => '');
      throw new ZoteroApiError({ status: res.status, message: `File storage upload failed (${res.status}). ${b.slice(0, 200)}` });
    }
  }

  async registerUpload(lib: LibraryRef, key: string, uploadKey: string, replaceMd5?: string): Promise<void> {
    const headers: Record<string, string> = {
      ...this.headers(),
      'Content-Type': 'application/x-www-form-urlencoded',
    };
    if (replaceMd5) headers['If-Match'] = replaceMd5;
    else headers['If-None-Match'] = '*';
    const url = `${this.baseUrl}${this.prefix(lib)}/items/${key}/file`;
    const res = await this.fetcher.fetch(url, {
      method: 'POST',
      headers,
      body: `upload=${encodeURIComponent(uploadKey)}`,
    });
    if (!res.ok) {
      const b = await res.text().catch(() => '');
      throw new ZoteroApiError({
        status: res.status,
        message: actionableMessage(res.status, b, res.headers, this.reqCtx('POST', url)),
        body: b,
      });
    }
  }

  async downloadFileBytes(
    lib: LibraryRef,
    key: string,
  ): Promise<{ bytes: Uint8Array; contentType?: string; etag?: string }> {
    const url = `${this.baseUrl}${this.prefix(lib)}/items/${key}/file`;
    const res = await this.fetcher.fetch(url, { method: 'GET', headers: this.headers() }, FILE_TRANSFER);
    if (!res.ok) {
      const b = await res.text().catch(() => '');
      throw new ZoteroApiError({
        status: res.status,
        message: actionableMessage(res.status, b, res.headers, this.reqCtx('GET', url)),
        body: b,
      });
    }
    return {
      bytes: new Uint8Array(await res.arrayBuffer()),
      contentType: res.headers.get('content-type') ?? undefined,
      etag: res.headers.get('etag') ?? undefined,
    };
  }

  // ---- Writes ----

  /** Read the library's current version (used as a precondition for deletes/mixed writes). */
  async currentLibraryVersion(lib: LibraryRef): Promise<number> {
    const { headers } = await this.getJson(this.prefix(lib) + '/items', this.buildQuery({ limit: 1 }));
    return numOrUndef(headers.get('last-modified-version')) ?? 0;
  }

  /**
   * Report a finished write to `onWrite`. Never lets an observer's failure surface as a
   * failed write: the write already happened, and reporting it is bookkeeping.
   */
  private reported(
    lib: LibraryRef,
    type: WrittenObjectType,
    keys: string[],
    removed: boolean,
  ): void {
    if (!this.onWrite || keys.length === 0) return;
    try {
      this.onWrite(lib, type, keys, removed);
    } catch {
      // Bookkeeping only; a write that succeeded must not be reported as failed.
    }
  }

  /** Create/update items (batch POST /items). Objects with key+version update; without key create. */
  async writeItems(
    lib: LibraryRef,
    objects: any[],
    opts: { libraryVersion?: number } = {},
  ): Promise<WriteResult> {
    const result = await this.postArray(this.prefix(lib) + '/items', objects, opts.libraryVersion);
    this.reported(lib, 'items', result.successful.map((s) => s.key), false);
    return result;
  }

  async writeCollections(
    lib: LibraryRef,
    objects: any[],
    opts: { libraryVersion?: number } = {},
  ): Promise<WriteResult> {
    const result = await this.postArray(this.prefix(lib) + '/collections', objects, opts.libraryVersion);
    this.reported(lib, 'collections', result.successful.map((s) => s.key), false);
    return result;
  }

  async writeSearches(
    lib: LibraryRef,
    objects: any[],
    opts: { libraryVersion?: number } = {},
  ): Promise<WriteResult> {
    const result = await this.postArray(this.prefix(lib) + '/searches', objects, opts.libraryVersion);
    this.reported(lib, 'searches', result.successful.map((s) => s.key), false);
    return result;
  }

  /** Partial single-item update (PATCH). Returns the new library version. 412 on stale version. */
  async patchItem(lib: LibraryRef, key: string, patch: Record<string, unknown>, version: number): Promise<number> {
    const url = `${this.baseUrl}${this.prefix(lib)}/items/${key}`;
    const res = await this.fetcher.fetch(url, {
      method: 'PATCH',
      headers: {
        ...this.headers(),
        'Content-Type': 'application/json',
        'If-Unmodified-Since-Version': String(version),
      },
      body: JSON.stringify(patch),
    });
    if (!res.ok) {
      const body = await res.text().catch(() => '');
      throw new ZoteroApiError({
        status: res.status,
        message: actionableMessage(res.status, body, res.headers, this.reqCtx('PATCH', url)),
        currentVersion: numOrUndef(res.headers.get('last-modified-version')),
        body,
      });
    }
    const newVersion = numOrUndef(res.headers.get('last-modified-version')) ?? version;
    this.reported(lib, 'items', [key], false);
    return newVersion;
  }

  async deleteItems(lib: LibraryRef, keys: string[], libraryVersion: number): Promise<void> {
    await this.deleteByKeys(this.prefix(lib) + '/items', 'itemKey', keys, libraryVersion);
    this.reported(lib, 'items', keys, true);
  }

  async deleteCollections(lib: LibraryRef, keys: string[], libraryVersion: number): Promise<void> {
    await this.deleteByKeys(this.prefix(lib) + '/collections', 'collectionKey', keys, libraryVersion);
    this.reported(lib, 'collections', keys, true);
  }

  async deleteSearches(lib: LibraryRef, keys: string[], libraryVersion: number): Promise<void> {
    await this.deleteByKeys(this.prefix(lib) + '/searches', 'searchKey', keys, libraryVersion);
    this.reported(lib, 'searches', keys, true);
  }

  private writeToken(): string {
    return randomBytes(16).toString('hex');
  }

  private async postArray(path: string, objects: any[], libraryVersion?: number): Promise<WriteResult> {
    const merged: WriteResult = {
      successful: [],
      unchanged: [],
      failed: [],
      newLibraryVersion: libraryVersion ?? 0,
    };
    let currentVersion = libraryVersion ?? 0;
    let offset = 0;
    for (const c of chunk(objects, 50)) {
      const headers: Record<string, string> = { ...this.headers(), 'Content-Type': 'application/json' };
      const withVersion = c.filter((o) => o && typeof o.version === 'number').length;
      if (withVersion === c.length && c.length > 0) {
        // all updates: per-object version provides concurrency; no extra header needed
      } else if (withVersion === 0) {
        headers['Zotero-Write-Token'] = this.writeToken();
      } else {
        headers['If-Unmodified-Since-Version'] = String(currentVersion);
      }
      const url = `${this.baseUrl}${path}`;
      const res = await this.fetcher.fetch(url, {
        method: 'POST',
        headers,
        body: JSON.stringify(c),
      });
      if (!res.ok) {
        const body = await res.text().catch(() => '');
        throw new ZoteroApiError({
          status: res.status,
          message: actionableMessage(res.status, body, res.headers, this.reqCtx('POST', url)),
          currentVersion: numOrUndef(res.headers.get('last-modified-version')),
          body,
        });
      }
      const json = await res.json();
      this.mergeWriteBody(merged, json, offset);
      const newV = numOrUndef(res.headers.get('last-modified-version'));
      if (newV !== undefined) currentVersion = newV;
      merged.newLibraryVersion = currentVersion;
      offset += c.length;
    }
    return merged;
  }

  private mergeWriteBody(merged: WriteResult, json: any, offset: number): void {
    for (const [idx, obj] of Object.entries<any>(json.successful ?? {})) {
      merged.successful.push({ index: offset + Number(idx), key: obj.key, version: obj.version });
    }
    for (const [idx, key] of Object.entries<any>(json.success ?? {})) {
      const index = offset + Number(idx);
      if (!merged.successful.some((s) => s.index === index)) {
        merged.successful.push({ index, key: String(key) });
      }
    }
    for (const key of Object.values<any>(json.unchanged ?? {})) merged.unchanged.push(String(key));
    for (const [idx, info] of Object.entries<any>(json.failed ?? {})) {
      merged.failed.push({
        index: offset + Number(idx),
        key: info.key,
        code: info.code,
        message: info.message,
      });
    }
  }

  private async deleteByKeys(
    path: string,
    keyParam: string,
    keys: string[],
    libraryVersion: number,
  ): Promise<void> {
    for (const c of chunk(keys, 50)) {
      const url = `${this.baseUrl}${path}?${keyParam}=${c.map(encodeURIComponent).join(',')}`;
      const res = await this.fetcher.fetch(url, {
        method: 'DELETE',
        headers: { ...this.headers(), 'If-Unmodified-Since-Version': String(libraryVersion) },
      });
      if (!res.ok) {
        const body = await res.text().catch(() => '');
        throw new ZoteroApiError({
          status: res.status,
          message: actionableMessage(res.status, body, res.headers, this.reqCtx('DELETE', url)),
          currentVersion: numOrUndef(res.headers.get('last-modified-version')),
          body,
        });
      }
    }
  }
}

function chunk<T>(arr: T[], size: number): T[][] {
  const out: T[][] = [];
  for (let i = 0; i < arr.length; i += size) out.push(arr.slice(i, i + size));
  return out;
}

function numOrUndef(v: string | null): number | undefined {
  if (v === null) return undefined;
  const n = Number(v);
  return Number.isFinite(n) ? n : undefined;
}
