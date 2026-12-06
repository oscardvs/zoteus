/**
 * Item keys checked before they reach Zotero's `itemKey` filter (#128).
 *
 * Both APIs drop an `itemKey` value that is not a valid key and answer as if there were no
 * filter at all. Measured 2026-12-06 on Zotero 10 desktop and api.zotero.org: `itemKey=K1`,
 * a seven-character key, a valid key in lowercase, and an eight-character key holding a
 * `0`, `1` or `O` all answered with the whole library (3202 and 3090 items), where a
 * well-formed key the library lacks answers with nothing. So an export, a bibliography or
 * a `[[cite:...]]` given a malformed key rendered unrelated items with no error.
 *
 * The test is Zotero's own key alphabet, not "eight letters or digits": Zotero never puts
 * 0, 1 or O in a key, and treats a value containing one as no key.
 */

/** Zotero's key alphabet: the digits 2 to 9 and the capital letters except O. */
export const ZOTERO_KEY = /^[23456789ABCDEFGHIJKLMNPQRSTUVWXYZ]{8}$/;

export class InvalidItemKeyError extends Error {
  constructor(readonly keys: string[]) {
    super(
      `${keys.length === 1 ? 'This is not a Zotero item key' : 'These are not Zotero item keys'}: ` +
        `${keys.map((k) => JSON.stringify(k)).join(', ')}. An item key is 8 characters, digits 2-9 and ` +
        'capital letters other than O (e.g. "ABCD2345"). Zotero ignores any other value and would have answered ' +
        'with the whole library, so nothing was requested. Find the key with zotero_search_items; a citation key ' +
        'such as "smith2020" is not an item key.',
    );
    this.name = 'InvalidItemKeyError';
  }
}

/**
 * The keys as Zotero spells them, or an InvalidItemKeyError naming every one that is not a
 * key. Surrounding space is trimmed and a lowercase key is upper-cased, because models
 * routinely lowercase a key they copied out of prose and Zotero's keys are case-sensitive.
 * A blank entry is refused like any other non-key: dropping it could leave no filter at all.
 */
export function normalizeItemKeys(keys: readonly string[]): string[] {
  const out: string[] = [];
  const bad: string[] = [];
  for (const raw of keys) {
    const key = raw.trim().toUpperCase();
    if (ZOTERO_KEY.test(key)) out.push(key);
    else bad.push(raw);
  }
  if (bad.length) throw new InvalidItemKeyError(bad);
  return out;
}

/** The same for the comma-joined form the API parameter takes. */
export function normalizeItemKeyParam(param: string | undefined): string | undefined {
  if (param === undefined) return undefined;
  return normalizeItemKeys(param.split(',')).join(',');
}
