/**
 * The title of a Zotero item, whatever field its type keeps it in.
 *
 * Zotero's base field `title` is stored under a type-specific name for three item types:
 * `caseName` for a case, `nameOfAct` for a statute and `subject` for an email. Their records
 * carry no `title` key at all, so every reader that took `data.title` showed a treaty, an act
 * or a judgment as "(untitled)", and the search index never held its name (#134). Read
 * titles through this, never through `data.title` alone.
 *
 * Takes the item's `data` object (or a record whose fields sit at the top level, which the
 * callers that already unwrapped one pass). Returns undefined when the item has no title,
 * so each caller keeps its own placeholder.
 */
const TITLE_FIELDS = ['title', 'caseName', 'nameOfAct', 'subject'] as const;

export function itemTitle(data: unknown): string | undefined {
  if (!data || typeof data !== 'object') return undefined;
  const d = data as Record<string, unknown>;
  for (const field of TITLE_FIELDS) {
    const value = d[field];
    if (typeof value === 'string' && value.trim()) return value;
  }
  return undefined;
}
