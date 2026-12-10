/**
 * W3.81 (`BA-clog-17`): the canonical order is a decision this codebase makes, not
 * a property of whatever ICU data the runtime happens to ship.
 *
 * Every canonical artifact in the change log — the sorted keys inside `before` and
 * `after`, the order of `changes`, and (through the diff digest) the chain hash —
 * used to be ordered with `String.prototype.localeCompare`. That is a **collation**
 * comparison: it depends on the default locale, on the ICU version linked into the
 * Node binary, and on whether the build is small-icu or full-icu. Two installations
 * verifying the same row could therefore disagree about the order of its keys, and a
 * hash is the one thing that must not depend on which container reads it:
 *
 * - `localeCompare` is not an ordering over code points: it ignores case and
 *   punctuation at the primary level (`'a-b'` and `'ab'` are adjacent, `'A'` sorts
 *   with `'a'`), which is exactly what a human index wants and what a hash cannot
 *   afford;
 * - it can answer `0` for two different strings (a canonical form must be a total
 *   order, and `0` means "same string");
 * - Node built with `--with-intl=none` falls back to a different implementation
 *   again, so "it works here" is not a proof about production.
 *
 * This comparator is the alternative: **Unicode code point order**, which is also
 * UTF-8 byte order (UTF-8 was designed so the two agree). It has no locale, no ICU
 * dependency, no normalization step, and no configuration — the same bytes on every
 * runtime, in every container, forever.
 *
 * It is deliberately **not** RFC 8785 (JCS), which sorts by UTF-16 code units: that
 * order is *not* byte order — an astral character (U+10000…, a surrogate pair in
 * UTF-16) sorts **before** U+E000…U+FFFF under UTF-16 rules and **after** it by code
 * point. Since the artifact here is a byte digest of UTF-8, ordering by the bytes is
 * the property that matters; `canonical-json-order.spec.ts` pins the difference
 * (astral vs U+FFFD) so nobody "fixes" it back.
 *
 * The existing `canonicalizeJson` keeps the legacy collation order on purpose: rows
 * written under hash versions 1–3 committed to that order, and re-verifying them
 * under a new rule would report intact history as tampered. Version 4 is where new
 * rows start using this one (`computeChangeLogHash`).
 */
export function compareCanonicalJsonStrings(left: string, right: string): number {
  let leftIndex = 0;
  let rightIndex = 0;
  const leftLength = left.length;
  const rightLength = right.length;
  while (leftIndex < leftLength && rightIndex < rightLength) {
    const leftCodePoint = left.codePointAt(leftIndex) as number;
    const rightCodePoint = right.codePointAt(rightIndex) as number;
    if (leftCodePoint !== rightCodePoint) {
      return leftCodePoint < rightCodePoint ? -1 : 1;
    }
    // A code point above the BMP occupies a surrogate pair in UTF-16.
    leftIndex += leftCodePoint > 0xffff ? 2 : 1;
    rightIndex += rightCodePoint > 0xffff ? 2 : 1;
  }
  if (leftIndex < leftLength) return 1;
  if (rightIndex < rightLength) return -1;
  return 0;
}

/** A copy, sorted by {@link compareCanonicalJsonStrings}. Never mutates the input. */
export function sortCanonicalJsonStrings(values: readonly string[]): string[] {
  return [...values].sort(compareCanonicalJsonStrings);
}
