import type { ZoteusConfig } from '../config.js';
import type { Capabilities } from './capabilities.js';
import type {
  WebApiClient,
  LibraryRef,
  ItemQuery,
  ListResult,
  KeyInfo,
  VersionsResult,
  WrittenObjectType,
} from '../api/web-client.js';
import type { LocalApiClient, SyncObjectType } from '../api/local-client.js';
import type { VersionBackend } from '../features/search/backend.js';
import { itemsByKey, matchingWorks, type ItemSearchResult } from './search-parents.js';
import { PendingCloudWrites, type PendingWrite } from './pending-writes.js';
import { normalizeItemKeyParam, normalizeItemKeys } from '../api/item-keys.js';

/** The largest page either API serves for /collections. */
const COLLECTION_PAGE = 100;

/** Where a collection crawl stops: 100 pages. The answer then says it stopped. */
export const MAX_COLLECTIONS = 10_000;

/**
 * The collections of `read` that are not in the trash.
 *
 * api.zotero.org keeps a trashed collection in its ordinary /collections listing, flagged
 * `data.deleted: true`, while the desktop app leaves it out (its local API lists through
 * `Zotero.Collections.getByLibrary` without `includeTrashed`, read in Zotero 10's
 * server_localAPI.js). So the same library listed a collection from the cloud that the user
 * had deleted, and did not from the desktop. Zotero flags every subcollection when it trashes
 * a collection; one whose own flag is missing but whose parent, or any ancestor, is flagged
 * sits in the trash all the same, and listing it would leave a row whose parent is absent.
 * An ancestor that was never read (a capped crawl) cannot be judged, so it is kept.
 */
function outsideTrash(read: any[]): any[] {
  const byKey = new Map(read.map((c) => [c?.key ?? c?.data?.key, c]));
  const trashed = (c: any): boolean => {
    const seen = new Set<string>();
    for (let at = c; at; at = byKey.get(at.data?.parentCollection)) {
      if (at.data?.deleted) return true;
      const key = at.key ?? at.data?.key;
      if (seen.has(key)) return false;
      seen.add(key);
    }
    return false;
  };
  return read.filter((c) => !trashed(c));
}

/** The page size a caller that named no `limit` gets, matching zotero_search_items. */
const DEFAULT_PAGE = 25;

/**
 * A `tag` or `itemType` filter with its `&&` conjunctions turned into repeated parameters,
 * which is the only AND either Zotero API understands.
 *
 * zotero_search_items documents `&&` as AND ("to-read && 2024"), and neither API has ever
 * read it that way: both take the whole string as one tag name, so the tool's own example
 * found nothing, and the cloud refuses an `itemType` written so with HTTP 400 "Invalid
 * itemType". Measured on 2026-10-01 against a library where 7 items carry both "World
 * Models" and "method · diffusion": repeated parameters answered 7 on both APIs, the `&&`
 * spelling 0 on both. Each part keeps its own syntax, so "-attachment && -note" is two
 * negations and "a || b && c" is (a or b) and c, as Zotero reads repeated parameters.
 */
export function splitConjunction(value: string | string[] | undefined): string | string[] | undefined {
  if (value === undefined) return undefined;
  const parts = (Array.isArray(value) ? value : [value]).flatMap((v) =>
    v.includes('&&') ? v.split('&&').map((part) => part.trim()).filter(Boolean) : [v],
  );
  return Array.isArray(value) || parts.length > 1 ? parts : parts[0];
}

export interface LibraryRouterOptions {
  config: ZoteusConfig;
  capabilities: Capabilities;
  web: WebApiClient;
  local?: LocalApiClient;
}

export interface ReadOpts {
  library?: LibraryRef;
  /**
   * Force this read to one API instead of letting the router choose.
   *
   * For crawls that span many requests and then RECORD which API served them. The routing
   * rule is re-evaluated per request, and whether the desktop app is up can change while a
   * crawl runs, so an index build that let the rule decide each page could splice pages
   * from two APIs together and stamp the result with a single library version — and the
   * two APIs number their versions independently, so the next incremental update would
   * diff against a sequence its rows never came from.
   *
   * Pinning the decision instead makes the crawl coherent by construction: if the app it
   * chose goes away mid-crawl the read fails, the build ends in `error`, and no stamp is
   * written. That is the right outcome — better a build to redo than an index that quietly
   * claims to be current.
   */
  backend?: VersionBackend;
}

/**
 * Decides whether a READ is served by the desktop local API or the cloud Web API.
 * Rule: use local for the default personal (user) library, and for a group library the
 * desktop actually holds, whenever the local API is up and not disabled; everything else
 * -> cloud.
 *
 * Groups were cloud-only until Zotero 10, which began serving /groups/<id> locally. That
 * is why the rule used to read "personal library only": on a Zotero 10 install with no
 * cloud key, the old rule returned nothing for a group the desktop was holding all along.
 */
export class LibraryRouter {
  private readonly config: ZoteusConfig;
  private readonly capabilities: Capabilities;
  private readonly web: WebApiClient;
  private readonly local?: LocalApiClient;
  private readonly pending = new PendingCloudWrites();

  constructor(opts: LibraryRouterOptions) {
    this.config = opts.config;
    this.capabilities = opts.capabilities;
    this.web = opts.web;
    this.local = opts.local;
  }

  whoami(): KeyInfo | null {
    return this.capabilities.cloud;
  }

  defaultLibrary(): LibraryRef {
    if (this.config.libraryId) return { type: this.config.libraryType, id: this.config.libraryId };
    if (this.capabilities.cloud) return { type: 'user', id: this.capabilities.cloud.userID };
    // Local-only mode: the desktop personal library is addressed as users/0.
    return { type: 'user', id: 0 };
  }

  private useLocal(library: LibraryRef, pinned?: VersionBackend): boolean {
    // A pinned read has already been routed once, by `servesLocally`, and is repeating that
    // decision rather than making a new one.
    if (pinned) return pinned === 'local';
    if (!this.local || !this.capabilities.localApi || this.config.local === 'off') return false;
    const personalId = this.capabilities.cloud?.userID ??
      (this.config.libraryType === 'user' ? this.config.libraryId : undefined) ?? 0;
    // users/0 maps to the desktop's own personal library, whatever its cloud id.
    if (library.type === 'user') return library.id === personalId || library.id === 0;
    // A group only if this desktop holds it; otherwise the read belongs to the cloud.
    // Capabilities is a published interface: an older caller may hand us a literal with
    // no localGroupIds at all, and a missing field must route to the cloud, not throw.
    return (this.capabilities.localGroupIds ?? []).includes(library.id);
  }

  /**
   * Whether a read of this library goes to the desktop app rather than the cloud. Public
   * because the two APIs number their library versions independently: anything that STORES
   * a version (the search index's stamp) has to record which sequence it came from, and a
   * routing change between runs must invalidate it rather than diff across the two.
   *
   * Answers the standing rule, deliberately ignoring the pending-write override below. The
   * callers are the ones that pin a whole crawl and stamp the result, and a write would
   * otherwise flip their answer for a few minutes, changing the recorded backend and
   * forcing the index to be rebuilt from scratch. They keep reading the desktop and stay a
   * write behind, which is what an index that stamps its own as-of version already means.
   */
  servesLocally(library?: LibraryRef): boolean {
    return this.useLocal(library ?? this.defaultLibrary());
  }

  /**
   * The library slot a pending write is filed under. The personal library has two
   * spellings, users/0 on the desktop and users/<cloud id> on the Web API, and a write
   * addressed one way has to be found again by a read addressed the other. Mirrors the
   * personal-library test in `useLocal`.
   */
  private librarySlot(library: LibraryRef): string {
    const personalId = this.capabilities.cloud?.userID ??
      (this.config.libraryType === 'user' ? this.config.libraryId : undefined) ?? 0;
    if (library.type === 'user' && (library.id === personalId || library.id === 0)) return 'user:default';
    return `${library.type}:${library.id}`;
  }

  /**
   * Record a cloud write so that reads of that library stop being answered by a desktop app
   * that has not synced it yet.
   *
   * The bug this closes: group writes all went to the cloud, and personal-library writes
   * from zotero_create_items and zotero_update_item did too, while reads of both went to the
   * desktop whenever it held the library. Measured against a real Zotero 10 and a real
   * cloud key, an item created in either library came back "Wrote 1 item(s)" with its key,
   * and the very next zotero_search_items found nothing and zotero_get_item answered
   * "Local API 404". An agent that verifies its own writes is told they did not happen, and
   * writes them again.
   *
   * The obvious repair, holding the library version the write returned and reading from the
   * cloud until the desktop reaches it, does not work: the sequences are unrelated. On this
   * machine the personal library was at cloud version 3476 and desktop version 681, and the
   * test group at cloud 15 and desktop 5, so the desktop never "reaches" a cloud version and
   * every library would stay pinned to the cloud forever after one write. What IS comparable
   * is the desktop against itself, so the witness is the written object: reads go to the
   * cloud until the desktop can show it has that object, and has it at a version newer than
   * the one it held before the write.
   *
   * The entry is recorded synchronously, before the baseline is measured, because the entry
   * is what pins reads; a read arriving in the meantime must find it already there.
   *
   * Writes now go to the desktop for every library it holds, groups included, so an entry
   * arises only when a cloud write had to happen anyway: the app was down or refused local
   * writes, or a group the app does not hold (which `useLocal` never routes locally, so
   * there the entry is inert). Desktop writes record nothing: reads of a library the app
   * holds already go to it. While an entry stands, the write tools keep that library's
   * writes on the cloud as well (`awaitingDesktopSync`), so reads and writes never split
   * between a cloud that has the latest write and a desktop that does not.
   */
  noteCloudWrite(
    lib: LibraryRef,
    type: WrittenObjectType,
    keys: string[],
    removed = false,
  ): void {
    // Any one key witnesses the whole write, and the last is the newest.
    const key = keys[keys.length - 1];
    if (!key) return;
    const slot = this.librarySlot(lib);
    const write: PendingWrite = { type, key, removed, before: undefined };
    this.pending.note(slot, write);
    // A delete is watched for the object disappearing, so it needs no baseline; and a
    // library the desktop does not serve has nothing to compare against.
    if (removed || !this.local || !this.useLocal(lib)) return;
    void this.local
      .objectVersion(type, key, lib)
      .then((before) => this.pending.setBaseline(slot, write, before))
      .catch(() => {
        // Keep the cloud override when no baseline could be established. Presence alone
        // cannot distinguish a synced write from an existing item with stale fields.
        // A later write may replace this witness; otherwise it lasts for this process.
      });
  }

  /**
   * Whether a read of `library` goes to the desktop app right now: the standing rule, then
   * the pending-write override, exactly as every routed read here decides it. For a caller
   * that reads through a client of its own (an attachment's file bytes) but must route the
   * way the reads beside it do.
   */
  async readsLocally(library: LibraryRef): Promise<boolean> {
    return this.route(library);
  }

  /**
   * True when `library` is one the desktop serves, but a cloud write to it is still waiting
   * for the desktop to sync, so its reads are being answered by the cloud. Write tools ask
   * this before writing to the desktop (`desktopTakesWrites`) and keep the write on the
   * cloud while it holds: the desktop copy is behind, and a write there would be invisible
   * to the very reads that follow it. Costs nothing for a library nobody wrote to on the
   * cloud, and clears the entry the moment the desktop is seen to hold the write, exactly as
   * the next read would.
   */
  async awaitingDesktopSync(library: LibraryRef): Promise<boolean> {
    return this.useLocal(library) && !(await this.route(library));
  }

  /**
   * The routing decision for one read: the standing rule, then the pending-write override.
   *
   * The override costs nothing on a library nobody has written to, which is every read on
   * the common path: with no entry for the library this returns after the same test
   * `servesLocally` makes, and issues no request of its own.
   */
  private async route(library: LibraryRef, pinned?: VersionBackend): Promise<boolean> {
    if (pinned) return pinned === 'local';
    if (!this.useLocal(library)) return false;
    const slot = this.librarySlot(library);
    const write = this.pending.get(slot);
    if (!write) return true;
    if (!(await this.desktopHasCaughtUp(library, write))) return false;
    // A newer write may have arrived while the desktop check was in flight. Its state
    // belongs to that write, not this read; keep this read on the cloud in that case too.
    return this.pending.clear(slot, write);
  }

  /**
   * Whether the desktop app now holds the pending write. One request to 127.0.0.1, and only
   * while a write is outstanding: it stops for good the moment Zotero syncs (measured at a
   * few minutes on this machine), and there is no timeout that gives up before then, because
   * until the desktop has the write the cloud is simply where the data is.
   */
  private async desktopHasCaughtUp(library: LibraryRef, write: PendingWrite): Promise<boolean> {
    if (!this.local) return false;
    // The baseline request starts asynchronously after the write. Until it resolves,
    // undefined is unknown, not "the item was absent". An existing item may still hold
    // the old fields even when a second probe can already answer. Deletions need no
    // baseline because absence itself witnesses them.
    if (!write.removed && write.before === undefined) return false;
    let now: number | null;
    try {
      now = await this.local.objectVersion(write.type, write.key, library);
    } catch {
      // An app that cannot answer cannot be shown to hold the write. The cloud took the
      // write and can take the read.
      return false;
    }
    if (write.removed) return now === null;
    if (now === null) return false;
    // A measured absence, unlike an unknown baseline, makes presence meaningful.
    if (write.before === null) return true;
    // It already had the object, so only its own version moving proves the write landed.
    return write.before !== undefined && now > write.before;
  }

  /** Item keys and versions (`?format=versions`), routed like every other read. */
  async itemVersions(
    opts: ReadOpts & { since?: number; top?: boolean; limit?: number; start?: number; itemType?: string } = {},
  ): Promise<VersionsResult> {
    const { library, backend, ...rest } = opts;
    const lib = library ?? this.defaultLibrary();
    if (await this.route(lib, backend)) return this.local!.itemVersions(rest, lib);
    return this.web.itemVersions(lib, rest);
  }

  async searchItems(query: ItemQuery & ReadOpts & { collapseToParents?: boolean } = {}): Promise<ItemSearchResult> {
    const { library, backend, collapseToParents, ...rest } = query;
    const lib = library ?? this.defaultLibrary();
    // The cloud refuses `qmode=fields` with a 400 ("Invalid 'qmode' value", measured
    // 2026-12-06), so a library it serves is searched in `everything`, the closest mode it
    // has, and the result says which mode ran. It is not the same search: the cloud's
    // `everything` adds notes and full text but does not reach every field (measured the
    // same day: an item's DOI matched nothing there in either mode, its title word did).
    if (rest.qmode === 'fields' && !(await this.route(lib, backend))) {
      const result = await this.searchItems({ ...query, qmode: 'everything' });
      return { ...result, qmode: 'everything' };
    }
    const q: ItemQuery = {
      ...rest,
      tag: splitConjunction(rest.tag),
      itemType: splitConjunction(rest.itemType),
      // A malformed key is dropped by both APIs, which then answer with the whole library
      // (#128), so it is refused here, before any request.
      ...(rest.itemKey !== undefined ? { itemKey: normalizeItemKeyParam(rest.itemKey) } : {}),
    };
    if (collapseToParents) {
      // Without a filter every work already matches in its own right.
      if (q.q || q.tag || q.itemType || q.itemKey || q.collectionKey || q.since) {
        return this.topLevelSearch(lib, backend, q, true);
      }
      q.top = true;
    }
    // `top` combined with an `itemType` filter is a shape neither API answers the way the
    // tool promises, so Zoteus works it out itself (#79).
    if (q.top && q.itemType) return this.topLevelSearch(lib, backend, q);
    if (await this.route(lib, backend)) {
      // So is `top` with a `tag` filter, on the desktop alone: it runs the tag as a
      // sub-search that ignores `top` (the cause of #79 again), so tagged child notes came
      // back as top-level items. Measured 2026-10-01: `/items/top?tag=HILDA-reviewed`
      // answered 34 on the desktop, 17 of them child notes, where the cloud answered the
      // 17 top-level items that carry the tag. The cloud is right about tags, so only the
      // desktop pays the key intersection.
      if (q.top && q.tag) return this.topLevelSearch(lib, 'local', q);
      return this.local!.listItems(q, lib);
    }
    return this.web.listItems(lib, q);
  }

  /**
   * Both modes use the same two key sets. `collapseToParents` resolves child
   * matches to works. `top` keeps only hits that are themselves top-level.
   *
   * `top: true` together with an `itemType` filter, resolved by Zoteus rather than by the
   * API, because neither API answers that combination the way `top` is documented
   * ("Only top-level items"). Measured on 2026-09-12 against a 1302-item library held by
   * both a Zotero 10 desktop and the cloud, asking for `itemType=attachment, top=true`:
   *
   *   - the desktop local API DROPS the top-level restriction as soon as an `itemType`
   *     filter is present. `/items/top?itemType=attachment` answered Total-Results 363
   *     with all ten items of the first page carrying a `parentItem`, byte for byte the
   *     same answer as `/items?itemType=attachment`. `itemType=annotation` settles it:
   *     an annotation is never top-level, yet `/items/top` reported all 543 of them.
   *     This is what #79 reported.
   *   - the cloud Web API keeps its promise about `parentItem` but breaks the other one:
   *     it maps each matching child UP to its top-level parent, so the same request came
   *     back as 263 preprints, books and conference papers, not one of them an
   *     attachment. No `parentItem` anywhere, and no item of the requested type either.
   *
   * The true answer for that library is zero standalone attachments, which is what this
   * method returns on both backends.
   *
   * It also answers `top` with a `tag` filter on the desktop, which drops `top` the same way
   * (see searchItems). Nothing below depends on which filter it is: the first read applies
   * whatever filters came in, and the second is the top-level key set alone.
   *
   * Both APIs are correct about `top` with no `itemType` in play (`/items/top` alone gave
   * 320 of 1302, none with a `parentItem`; `/items/top?itemKey=<child>` answers with
   * nothing), so the restriction is only ever taken away from them for this one shape,
   * and the ordinary `top` listing that the search index and zotero_tag_audit page
   * through is left exactly as it was.
   *
   * `totalResults` counts the resolved works. Unresolved hits are reported separately. The whole
   * key set is intersected before anything is sliced, so the number the tool reports and
   * the pages it hands out come from one and the same list. That is affordable only
   * because keys are cheap (see `listItemKeys`); reading every candidate item instead
   * would have cost seconds per search on attachments alone.
   */
  private async topLevelSearch(
    lib: LibraryRef,
    backend: VersionBackend | undefined,
    q: ItemQuery,
    collapse = false,
  ): Promise<ItemSearchResult> {
    const useLocal = await this.route(lib, backend);
    const keysOf = (query: ItemQuery) =>
      useLocal ? this.local!.listItemKeys(query, lib) : this.web.listItemKeys(lib, query);
    const itemsOf = (query: ItemQuery) =>
      useLocal ? this.local!.listItems(query, lib) : this.web.listItems(lib, query);

    const { top: _top, limit, start, ...filters } = q;
    // Filters apply to the original hits only. For collapse, use Zotero's own
    // order of the works, even when only their attachments matched.
    const [matching, topLevel] = await Promise.all([
      keysOf({ ...filters, top: false }),
      keysOf({
        top: true,
        includeTrashed: filters.includeTrashed,
        ...(collapse ? { sort: filters.sort, direction: filters.direction } : {}),
      }),
    ]);
    let hits: string[];
    let grouped: Awaited<ReturnType<typeof matchingWorks>> | undefined;
    if (collapse) {
      if (matching.keys.length < matching.totalResults || topLevel.keys.length < topLevel.totalResults) {
        throw new Error('Zotero returned an incomplete key list. Retry or omit collapseToParents to see individual hits.');
      }
      grouped = await matchingWorks(
        matching.keys,
        topLevel.keys,
        itemsOf,
        filters.includeTrashed,
        useLocal ? () => this.local!.trashKeys(lib) : undefined,
      );
      hits = grouped.keys;
    } else {
      const isTopLevel = new Set(topLevel.keys);
      hits = matching.keys.filter((key) => isTopLevel.has(key));
    }

    const from = start ?? 0;
    const wanted = hits.slice(from, from + (limit ?? DEFAULT_PAGE));
    const fetched = await itemsByKey(wanted, itemsOf, {
      top: true,
      includeTrashed: filters.includeTrashed,
    });
    if (collapse && fetched.size < wanted.length) {
      throw new Error('Zotero did not return every work on this page. Retry the search to refresh the results.');
    }

    return {
      // Back in the order the keys came in, which is the caller's `sort`: neither API
      // promises to honour the order of an `itemKey` list.
      data: wanted.map((key) => fetched.get(key)).filter(Boolean),
      totalResults: hits.length,
      lastModifiedVersion: matching.lastModifiedVersion,
      ...(grouped && { matchedAttachmentKeys: grouped.matchedAttachmentKeys }),
      ...(grouped?.unresolvedHits && { unresolvedHits: grouped.unresolvedHits }),
    };
  }

  async getItem(
    key: string,
    opts: ReadOpts & { include?: string; format?: string; style?: string; locale?: string } = {},
  ): Promise<any> {
    const { library, backend, ...rest } = opts;
    const lib = library ?? this.defaultLibrary();
    // `backend` is honoured like every other read: a crawl that pinned one API (the
    // full-text map, #119) must not have its single-key fallback answered by the other.
    if (await this.route(lib, backend)) return this.local!.getItem(key, rest, lib);
    return this.web.getItem(lib, key, rest);
  }

  async getItemChildren(key: string, opts: ReadOpts & ItemQuery = {}): Promise<ListResult> {
    const { library, ...rest } = opts;
    const lib = library ?? this.defaultLibrary();
    // Prefer the desktop app for the personal library (local-only mode has no cloud
    // fallback — hitting api.zotero.org with user id 0 yields "Invalid user ID").
    if (await this.route(lib)) return this.local!.getItemChildren(key, rest, lib);
    return this.web.getItemChildren(lib, key, rest);
  }

  /**
   * Indexed full text for an attachment (null when there is none).
   *
   * Routed like every other read, so a running desktop app answers key-free: Zotero 7+
   * serves the same `/fulltext` endpoints locally as the cloud does. Before this was
   * routed, full-text reads went to api.zotero.org unconditionally and failed outright in
   * local-only mode (no key, and the personal library addressed as users/0).
   */
  async getFullText(key: string, opts: ReadOpts = {}): Promise<any | null> {
    const lib = opts.library ?? this.defaultLibrary();
    if (await this.route(lib, opts.backend)) return this.local!.getFullText(key, lib);
    return this.web.getFullText(lib, key);
  }

  /** Attachment keys whose full text changed after `version`, mapped to that version. */
  async fullTextSince(version: number, opts: ReadOpts = {}): Promise<Record<string, number>> {
    const lib = opts.library ?? this.defaultLibrary();
    if (await this.route(lib, opts.backend)) return this.local!.fullTextSince(version, lib);
    return this.web.fullTextSince(lib, version);
  }

  /**
   * Tags with their usage counts, routed like every other read. Before this existed,
   * zotero_list_tags and zotero_tag_audit read tags from api.zotero.org unconditionally,
   * and in key-free local mode that is users/0, which the cloud rejects: on the majority
   * setup (desktop app, no cloud key) both tools were unreachable, and the desktop had
   * been serving /users/0/tags all along.
   */
  async listTags(
    opts: ReadOpts & { q?: string; limit?: number; start?: number } = {},
  ): Promise<ListResult> {
    const { library, backend, ...rest } = opts;
    const lib = library ?? this.defaultLibrary();
    if (await this.route(lib, backend)) return this.local!.listTags(rest, lib);
    return this.web.listTags(lib, rest);
  }

  /**
   * Object keys mapped to their versions for one type, routed like every other read: the
   * sync delta zotero_sync reports (#64, #26, #67, same cause as the tag reads above).
   *
   * Throws LocalApiUnsupportedError where the desktop app serves the library but has no
   * answer for that type. Deliberately NOT a per-type fallback to the cloud: the two APIs
   * number their library versions independently, so a delta answered half from each would
   * be handed back under a single `since` that belongs to neither sequence. A caller that
   * wants the whole delta from one API asks that one for all of it.
   */
  async versions(
    type: SyncObjectType,
    since: number,
    opts: ReadOpts = {},
  ): Promise<Record<string, number>> {
    const lib = opts.library ?? this.defaultLibrary();
    if (await this.route(lib, opts.backend)) return this.local!.objectVersions(type, since, lib);
    return this.web.versions(lib, type, since);
  }

  /**
   * The deletion log since a version, routed like every other read. Cloud-only in
   * practice: the desktop app keeps none, so a locally served library throws
   * LocalApiUnsupportedError here for the caller to report.
   */
  async deleted(since: number, opts: ReadOpts = {}): Promise<Record<string, string[]>> {
    const lib = opts.library ?? this.defaultLibrary();
    if (await this.route(lib, opts.backend)) return this.local!.deleted(since, lib);
    return this.web.deleted(lib, since);
  }

  /** ONE page of collections. Use {@link listAllCollections} for "every collection". */
  async listCollections(
    opts: ReadOpts & { top?: boolean; limit?: number; start?: number } = {},
  ): Promise<ListResult> {
    const { library, backend, ...rest } = opts;
    const lib = library ?? this.defaultLibrary();
    if (await this.route(lib, backend)) return this.local!.listCollections(rest, lib);
    return this.web.listCollections(lib, rest);
  }

  /**
   * Every collection in a library, a page at a time, up to `cap`.
   *
   * Both APIs serve /collections in pages (the cloud's default page is 25 and its largest
   * 100), so one listCollections call is the first page and says nothing about the rest.
   * On a library of 1,460 collections that read as "the collection is gone", and a lookup
   * by name created a duplicate of one that was on page two (#90).
   *
   * The crawl stops on a short page or a page with no new key, never on Total-Results
   * alone: a missing header falls back to the page length, and stopping on it would be
   * the same silent first page again. The header is used for the report only. It is
   * pinned to the API that served its first page, so a desktop app that goes away halfway
   * fails the read instead of splicing two APIs' pages. `complete` is false when `cap`
   * stopped the crawl or Zotero reported more than it served.
   *
   * Collections in the trash are dropped from `data` and from `totalResults` (see
   * {@link outsideTrash}), after the crawl: the pages are counted with them in, so `start`
   * has to be too.
   */
  async listAllCollections(
    opts: ReadOpts & { top?: boolean } = {},
    cap = MAX_COLLECTIONS,
  ): Promise<{ data: any[]; totalResults: number; complete: boolean }> {
    const lib = opts.library ?? this.defaultLibrary();
    const backend: VersionBackend = opts.backend ?? ((await this.route(lib)) ? 'local' : 'cloud');
    const byKey = new Map<string, any>();
    let reported = 0;
    let capped = false;
    for (;;) {
      const page = await this.listCollections({
        library: lib,
        backend,
        top: opts.top,
        limit: COLLECTION_PAGE,
        start: byKey.size,
      });
      reported = Math.max(reported, page.totalResults);
      const before = byKey.size;
      for (const c of page.data) {
        const key = c?.key ?? c?.data?.key;
        if (typeof key === 'string' && !byKey.has(key)) byKey.set(key, c);
      }
      if (page.data.length < COLLECTION_PAGE || byKey.size === before) break;
      if (byKey.size >= cap) {
        capped = true;
        break;
      }
    }
    const read = [...byKey.values()].slice(0, cap);
    const data = outsideTrash(read);
    return {
      data,
      totalResults: Math.max(reported, byKey.size) - (read.length - data.length),
      complete: !capped && read.length >= reported,
    };
  }

  /**
   * One collection by key, or null when this library has no such collection. A direct
   * `GET /collections/<key>`, so it finds a collection wherever it would sit in a listing.
   */
  async getCollection(key: string, opts: ReadOpts = {}): Promise<any | null> {
    const lib = opts.library ?? this.defaultLibrary();
    if (await this.route(lib, opts.backend)) return this.local!.getCollection(key, lib);
    return this.web.getCollection(lib, key);
  }

  /**
   * Saved-search definitions, routed like every other read so a running desktop app serves
   * them with no cloud key (#64, #26, #67, same cause as the tag reads above).
   */
  async listSearches(opts: ReadOpts = {}): Promise<ListResult> {
    const lib = opts.library ?? this.defaultLibrary();
    if (await this.route(lib)) return this.local!.listSearches(lib);
    return this.web.listSearches(lib);
  }

  /**
   * Items exported in a bibliographic format, routed like every other read. Before this
   * existed, `zotero_format_bibliography item_keys` exported its CSL-JSON from
   * api.zotero.org unconditionally, and in key-free local mode that is users/0, which the
   * cloud rejects (#64).
   */
  async exportItems(
    params: ReadOpts & {
      format: string;
      itemKey?: string[];
      collectionKey?: string;
      q?: string;
      itemType?: string;
      limit?: number;
    },
  ): Promise<string> {
    const { library, backend, ...rest } = params;
    const lib = library ?? this.defaultLibrary();
    // Refused rather than sent: Zotero exports the whole library for a malformed key (#128).
    if (rest.itemKey) rest.itemKey = normalizeItemKeys(rest.itemKey);
    if (await this.route(lib, backend)) return this.local!.exportItems(rest, lib);
    return this.web.exportItems(lib, rest);
  }

  /**
   * A Zotero-rendered bibliography (`format=bib`) for item keys, routed like every other
   * read: the desktop app renders it, honouring the same style, locale and linkwrap
   * parameters, for any library it serves (#64).
   */
  async getBibliography(
    itemKeys: string[],
    opts: ReadOpts & { style?: string; locale?: string; linkwrap?: boolean } = {},
  ): Promise<string> {
    const { library, backend, ...rest } = opts;
    const lib = library ?? this.defaultLibrary();
    // Refused rather than sent: Zotero renders the whole library for a malformed key (#128).
    const keys = normalizeItemKeys(itemKeys);
    if (await this.route(lib, backend)) return this.local!.getBibliography(keys, rest, lib);
    return this.web.getBibliography(lib, keys, rest);
  }
}
