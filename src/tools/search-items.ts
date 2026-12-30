import { z } from 'zod';
import { provenance } from './common-output.js';
import type { ToolDefinition } from '../registry/registry.js';
import { libraryArgs } from './common-args.js';
import { okLibraryContent, optionalLibrary, withFailureKind } from '../registry/registry.js';
import { refuseUnknownCollection } from './collection-guard.js';
import { itemsByKey, type ReadItems } from '../router/search-parents.js';
import type { QuickSearchMode } from '../api/web-client.js';
import { itemTitle } from '../api/item-title.js';

const MAX_LIMIT = 100;

export function creatorSummary(creators: Array<{ lastName?: string; name?: string }> = []): string {
  const names = creators.map((c) => c.lastName ?? c.name).filter(Boolean) as string[];
  if (names.length === 0) return '';
  if (names.length <= 2) return names.join(' & ');
  return `${names[0]} et al.`;
}

// Only the displayed page needs enriching. Reuse any parent already on it and
// keep the child key usable even if a separate metadata request fails.
async function pageParents(rows: any[], read: ReadItems, includeTrashed?: boolean) {
  const known = new Map<string, any>(rows.map((i) => [i.key ?? i.data?.key, i]));
  const works = new Set<string>();
  const attachments = new Set<string>();
  for (const row of rows) {
    const d = row.data ?? row;
    if (!d.parentItem || known.has(d.parentItem)) continue;
    (d.itemType === 'annotation' ? attachments : works).add(d.parentItem);
  }
  const parents = await itemsByKey([...works], read, { top: true, includeTrashed });
  const files = await itemsByKey([...attachments], read, { itemType: 'attachment', includeTrashed });
  for (const [key, parent] of parents) known.set(key, parent);
  for (const [key, file] of files) known.set(key, file);
  return known;
}

function project(item: any, detailed: boolean, parents: Map<string, any>): Record<string, unknown> {
  const d = item.data ?? item;
  const base: Record<string, unknown> = {
    key: item.key ?? d.key,
    itemType: d.itemType,
    title: itemTitle(d) ?? '(untitled)',
    creatorSummary: creatorSummary(d.creators),
    date: d.date,
  };
  if (d.parentItem) {
    base.parentKey = d.parentItem;
    const parent = parents.get(d.parentItem);
    if (parent) {
      const fields = parent.data ?? parent;
      base.parentTitle = itemTitle(fields) ?? '(untitled)';
      base.parentCreatorSummary = creatorSummary(fields.creators);
      base.parentDate = fields.date;
    }
  }
  if (detailed) {
    base.version = item.version ?? d.version;
    base.tags = (d.tags ?? []).map((t: any) => t.tag);
    base.collections = d.collections ?? [];
    base.DOI = d.DOI;
    base.url = d.url;
  }
  return base;
}

const searchItems: ToolDefinition = {
  name: 'zotero_search_items',
  title: 'Search Zotero items',
  description:
    'Search or list items in a Zotero library or collection. Child hits include `parentKey`, `parentTitle`, `parentCreatorSummary` and `parentDate` when available. `top:true` excludes child items and can drop full-text matches found only in PDFs. Use `collapseToParents:true` instead to count, sort and page by work. ' +
    'Quick search via `q` retries an empty title/creator/year search in `fields` (all fields, tags, notes and annotations), then in `everything` (also indexed attachment text, slower). Set `qmode` explicitly to disable retries. ' +
    'On desktop use `fields` for report numbers, ISBNs or archive IDs. The cloud Web API substitutes `everything`, which can miss fields such as DOI. The response reports which mode ran. Scanned or unindexed PDFs can be missed even in `everything`. ' +
    'Use `||` for OR, `&&` for AND and a leading `-` to negate an itemType or tag, e.g. "journalArticle || book" or "-attachment". Escape a literal leading hyphen in a tag as "\\-". ' +
    'Use `since` for incremental queries, `sort` and `direction` for ordering, and `start` and `limit` to page through `totalResults`. The default concise format returns key, type, title, creator summary and date. Choose response_format "detailed" for version, tags, collections, DOI and URL before a write. Reads from the desktop local API when available, otherwise the cloud Web API. For conceptual queries by meaning, use zotero_semantic_search.',
  inputSchema: {
    q: z.string().optional().describe('Quick/full-text search string.'),
    qmode: z
      .enum(['titleCreatorYear', 'fields', 'everything'])
      .optional()
      .describe(
        'How `q` is matched: "titleCreatorYear" (default) searches titles, creators and years only; "fields" searches every field, tag, note and annotation but not attachment full text (Zotero\'s "All Fields & Tags"); "everything" also searches attachment full text, which is slow on a large library. Unset lets an empty default-mode result retry in "fields", then in "everything". On the cloud Web API, which has no "fields" mode, it runs as "everything", which there does not reach every field.',
      ),
    itemType: z.string().optional().describe('Boolean itemType filter, e.g. "journalArticle || book".'),
    tag: z.string().optional().describe('Boolean tag filter, e.g. "to-read && 2024".'),
    collectionKey: z
      .string()
      .optional()
      .describe(
        'Restrict to a collection by key. A key this library does not have is refused, never answered with the whole library.',
      ),
    top: z.boolean().optional().describe('Only top-level items. Excludes child notes and attachments, including PDF-only matches.'),
    collapseToParents: z.boolean().optional().describe(
      'Return each matching work once, including works found through children. Filters apply to hits. Sort, start, limit and totalResults apply to works. Reads all matching keys. Omit top:true.',
    ),
    since: z.number().int().optional().describe('Return items modified after this library version.'),
    includeTrashed: z.boolean().optional().describe('Also return items in the trash (default false).'),
    sort: z
      .string()
      .optional()
      .describe(
        'Zotero sort field, e.g. "dateModified" (the default), "dateAdded", "title", "creator", "date", "itemType".',
      ),
    direction: z.enum(['asc', 'desc']).optional().describe('Sort direction; Zotero\'s own default for the chosen `sort` field when unset.'),
    limit: z.number().int().min(1).max(MAX_LIMIT).optional().describe('Max items (default 25, max 100).'),
    start: z.number().int().min(0).optional().describe('Zero-based offset into the result set, for paging (default 0). Page with start += limit while `totalResults` is larger.'),
    response_format: z.enum(['concise', 'detailed']).optional().describe('Detail level of returned items.'),
    ...libraryArgs,
  },
  outputSchema: z
    .object({
      items: z
        .array(
          z
            .object({
              key: z.string().optional().describe('8-character item key; pass it to zotero_get_item or zotero_bibliography.'),
              itemType: z.string().optional().describe('Zotero item type, e.g. "journalArticle".'),
              title: z.string().optional().describe('Item title, or "(untitled)".'),
              creatorSummary: z.string().optional().describe('Short creator line, e.g. "Kalman & Bucy" or "Smith et al.".'),
              date: z.string().optional().describe('Date as Zotero stores it, e.g. "2019-04" or "1960".'),
              matchedAttachmentKeys: z.array(z.string()).optional().describe(
                'Attachment hits grouped under this work. Pass one key to zotero_get_fulltext to read that file.',
              ),
              parentKey: z.string().optional().describe('Immediate parent key of a child hit. For an annotation this is the attachment.'),
              parentTitle: z.string().optional().describe('Title of the parent when available.'),
              parentCreatorSummary: z.string().optional().describe('Short creator line of the parent.'),
              parentDate: z.string().optional().describe('Date on the parent record.'),
              version: z.number().optional().describe('Item version, needed before a write (response_format:"detailed" only).'),
              tags: z.array(z.string()).optional().describe('Tag names (response_format:"detailed" only).'),
              collections: z.array(z.string()).optional().describe('Collection keys the item is in (response_format:"detailed" only).'),
              DOI: z.string().optional().describe('DOI (response_format:"detailed" only).'),
              url: z.string().optional().describe('URL (response_format:"detailed" only).'),
            })
            .passthrough(),
        )
        .describe('The page of matching items, projected: concise by default, with the technical fields when response_format is "detailed".'),
      totalResults: z.number().describe('Matches in the whole result set, not just this page; page with start/limit while it is larger.'),
      unresolvedHits: z.number().optional().describe(
        'Child hits that could not be assigned to works. When present, totalResults counts only the resolved works.',
      ),
      libraryVersion: z.number().optional().describe("The library's Last-Modified-Version when the search ran."),
      qmode: z
        .string()
        .describe('The quick-search mode actually used: "titleCreatorYear", "fields" or "everything" ("fields" asked of the cloud runs as "everything").'),
      broadened: z.boolean().describe('True when an empty default-mode search was retried in "fields" and, if needed, "everything" mode.'),
      provenance,
    })
    .passthrough(),
  annotations: { readOnlyHint: true, destructiveHint: false, openWorldHint: true },
  handler: async (args, ctx) => {
    if (args.top && args.collapseToParents) {
      const text = 'Use top:true to exclude child hits or collapseToParents:true to include them under their work. Choose one.';
      return withFailureKind(
        { isError: true, content: [{ type: 'text', text }] },
        'conflicting_search_options',
      );
    }
    const detailed = args.response_format === 'detailed';
    const library = optionalLibrary(args, ctx);
    // A collection key the library does not have would otherwise be answered with the whole
    // library by the desktop app, so a scoped search would report every item in the library
    // as the collection's contents. Checked only when a key was given.
    const unknownCollection = await refuseUnknownCollection(
      ctx,
      args.collectionKey,
      library ?? ctx.router.defaultLibrary(),
      'searched',
    );
    if (unknownCollection) return unknownCollection;
    const baseQuery = {
      q: args.q,
      qmode: args.qmode,
      itemType: args.itemType,
      tag: args.tag,
      collectionKey: args.collectionKey,
      top: args.top,
      collapseToParents: args.collapseToParents,
      since: args.since,
      includeTrashed: args.includeTrashed,
      sort: args.sort,
      direction: args.direction,
      limit: args.limit ?? 25,
      start: args.start,
      library,
    };
    let result = await ctx.router.searchItems(baseQuery);
    // What ran: the router reports a substitution (fields on the cloud, #127).
    let effectiveQmode: QuickSearchMode = result.qmode ?? args.qmode ?? 'titleCreatorYear';

    // Auto-broaden on empty: the default `titleCreatorYear` mode matches only
    // title/creator/year, so "is X in my library" checks false-negative on terms that
    // live in another field (a report number, an ISBN) or only inside PDF text. When the
    // caller didn't pin a mode and the precise first page found nothing, retry in
    // `fields` (every field, tag, note and annotation), and in `everything` (plus
    // attachment full text) only if that is empty too. `fields` first because it is cheap
    // even on a miss, where `everything` scans the whole full-text index: 0.30 s against
    // 30.1 s for the same miss on a 10,000-item desktop library (#127). The cloud has no
    // `fields`, so there the first retry already runs as `everything` and is the last.
    // A grouped search counts the entire set on every page, so a zero total
    // means the same retry is needed even when paging through a broadened query.
    const broadened =
      Boolean(args.q) &&
      args.qmode === undefined &&
      (!args.start || args.collapseToParents === true) &&
      result.totalResults === 0;
    if (broadened) {
      result = await ctx.router.searchItems({ ...baseQuery, qmode: 'fields' });
      effectiveQmode = result.qmode ?? 'fields';
      if (result.totalResults === 0 && effectiveQmode === 'fields') {
        result = await ctx.router.searchItems({ ...baseQuery, qmode: 'everything' });
        effectiveQmode = result.qmode ?? 'everything';
      }
    }

    const parents = await pageParents(
      result.data,
      // A metadata failure only affects this batch. The summary flags any gaps.
      (query) => ctx.router.searchItems({ ...query, library }).catch(() => ({ data: [] })),
      args.includeTrashed,
    );
    const items = result.data.map((row) => {
      const item = project(row, detailed, parents);
      const keys = result.matchedAttachmentKeys?.get(row.key ?? row.data?.key);
      if (keys?.length) item.matchedAttachmentKeys = keys;
      return item;
    });
    const shown = items.length;
    const more =
      result.totalResults > shown + (args.start ?? 0)
        ? ' More available. Narrow with q/tag/itemType or page with start.'
        : '';

    let summary: string;
    if (broadened && result.totalResults > 0 && effectiveQmode === 'fields') {
      summary =
        `No title/author/year match; found ${result.totalResults} match(es) in other fields, tags, notes or ` +
        `annotations (attachment full text not searched); showing ${shown}.` +
        more;
    } else if (broadened && result.totalResults > 0) {
      summary =
        `No title/author/year match; found ${result.totalResults} full-text match(es) ` +
        `(searched all fields, notes & attachment text); showing ${shown}.` +
        more;
    } else if (args.top && effectiveQmode === 'everything' && result.totalResults === 0) {
      summary = 'No top-level matches.';
    } else if (effectiveQmode === 'fields' && result.totalResults === 0) {
      summary =
        'No match in any field, tag, note or annotation. Attachment full text was not searched; ' +
        'qmode "everything" searches it too, more slowly.';
    } else if (effectiveQmode === 'everything' && result.totalResults === 0) {
      // Calibrate the negative: full-text search only covers indexed text, so a miss
      // is strong evidence of absence but never proof.
      summary =
        "No match in titles, authors, or indexed full text. Scanned, un-OCR'd, or " +
        "not-yet-synced PDFs aren't full-text searchable, so this is strong but not " +
        'conclusive evidence of absence.';
    } else {
      summary = `Found ${result.totalResults} item(s); showing ${shown}.` + more;
    }

    if (args.top && effectiveQmode === 'everything') {
      summary += ' top:true can exclude PDF-only hits. Replace it with collapseToParents:true to include those works.';
    }
    if (result.unresolvedHits) {
      summary += ` Zotero could not identify the work for ${result.unresolvedHits} hit(s). The total may be incomplete. Omit collapseToParents to see individual hits.`;
    }
    if (args.collapseToParents && result.totalResults) summary += ' Counted once per work.';
    if (items.some((i) => i.parentKey && !i.parentTitle)) {
      summary += ' Some parent details were unavailable.';
    }

    if (args.qmode === 'fields' && effectiveQmode === 'everything') {
      summary +=
        ' Searched in "everything" mode: the cloud Web API has no "fields" mode. Its "everything" adds attachment ' +
        'full text but does not search every field (a DOI, for one, is not matched), so a miss on a field other ' +
        'than title, creator or year is not conclusive here; the desktop app searches every field.';
    }

    return okLibraryContent(
      {
        items,
        totalResults: result.totalResults,
        ...(result.unresolvedHits && { unresolvedHits: result.unresolvedHits }),
        libraryVersion: result.lastModifiedVersion,
        qmode: effectiveQmode,
        broadened,
      },
      summary,
    );
  },
};

export default searchItems;
