import { describe, it, expect } from 'vitest';
import { InvalidItemKeyError, normalizeItemKeyParam, normalizeItemKeys, ZOTERO_KEY } from '../../src/api/item-keys.js';

describe('normalizeItemKeys (#128)', () => {
  it('passes well-formed keys through unchanged', () => {
    expect(normalizeItemKeys(['QKYXUHSU', 'ABCD2345'])).toEqual(['QKYXUHSU', 'ABCD2345']);
    expect(normalizeItemKeys([])).toEqual([]);
  });

  it('upper-cases a lowercased key and trims space', () => {
    expect(normalizeItemKeys(['qkyxuhsu', ' ABCD2345 '])).toEqual(['QKYXUHSU', 'ABCD2345']);
  });

  it('refuses every value Zotero would ignore, naming each one', () => {
    // Each of these answered with the whole library on both APIs (measured 2026-12-06).
    const bad = ['K1', 'Q3992UV', 'collier2011', 'ABCDEFG0', 'ABCDEFG1', 'ABCDEFGO', ''];
    for (const key of bad) expect(() => normalizeItemKeys([key])).toThrow(InvalidItemKeyError);
    let caught: InvalidItemKeyError | undefined;
    try {
      normalizeItemKeys(['QKYXUHSU', 'K1', 'collier2011']);
    } catch (e) {
      caught = e as InvalidItemKeyError;
    }
    expect(caught?.keys).toEqual(['K1', 'collier2011']);
    expect(caught?.message).toContain('"K1", "collier2011"');
    expect(caught?.message).toMatch(/whole library/);
  });

  it("uses Zotero's own alphabet: no 0, 1 or O", () => {
    expect(ZOTERO_KEY.test('23456789')).toBe(true);
    expect(ZOTERO_KEY.test('ABCDEFGH')).toBe(true);
    expect(ZOTERO_KEY.test('ABCDEFGI')).toBe(true);
    expect(ZOTERO_KEY.test('ABCDEFG0')).toBe(false);
    expect(ZOTERO_KEY.test('ABCDEFG1')).toBe(false);
    expect(ZOTERO_KEY.test('ABCDEFGO')).toBe(false);
  });

  it('handles the comma-joined parameter form', () => {
    expect(normalizeItemKeyParam(undefined)).toBeUndefined();
    expect(normalizeItemKeyParam('qkyxuhsu,ABCD2345')).toBe('QKYXUHSU,ABCD2345');
    expect(() => normalizeItemKeyParam('QKYXUHSU,K1')).toThrow(InvalidItemKeyError);
    // A trailing comma would leave an empty key; dropping it silently could leave no filter.
    expect(() => normalizeItemKeyParam('')).toThrow(InvalidItemKeyError);
  });
});
