import {
  auditCursorMaxLength,
  auditLogActions,
  auditLogListMaxTake,
} from '../audit-log/audit-log.constants';

/*
  W2.52 (`BA-security-08`): the security journal's three identifiers are contracts, not strings.

  What the finding says, in its own words: `cursor`, `action` and `userId` had a minimum length and
  no maximum, the action regex bounded a prefix rather than a size, and the cursor was an unsigned
  blob. The consequence is not "a big string breaks the screen" — it is that the **transport** was
  the only place where those three values were described, so anything the regex happened to accept
  reached the repository as a legitimate filter.

  This module is that description, in one place, consumed by the DTO (field bounds) and by the guard
  (the whole-URL budget); the page token it also constrains is signed in
  `../audit-log/security-journal-cursor.ts`:

    * `action` — a member of the registered `auth.*` catalog, not a shape. An action the audit
      registry does not know cannot be filtered, because it cannot exist;
    * `userId` — a Prisma cuid, the only identifier this product issues for an account;
    * `cursor` — a signed envelope that also names the filter it belongs to, so a cursor cannot be
      replayed against another query.
*/

/**
 * Every action the journal may filter by: the registered `auth.*` entries of the audit catalog.
 *
 * Sorted and frozen so a caller cannot mutate it; derived from the catalog instead of a second
 * literal list, which is what makes "unknown action" arithmetic rather than a review habit.
 */
export const securityJournalActions: readonly string[] = Object.freeze(
  [...new Set(Object.values(auditLogActions).filter((action) => action.startsWith('auth.')))].sort(),
);

/** Longest catalog entry — the `action` field cannot be longer than the vocabulary it must match. */
export const securityJournalActionMaxLength = securityJournalActions.reduce(
  (longest, action) => Math.max(longest, action.length),
  0,
);

/** Path of the only route this module describes. */
export const securityJournalPath = '/security/audit-log';

/*
  Whole-URL budget, computed from the field bounds instead of guessed:

    "?take="         1 + 5 + 3     (the largest allowed page size is three digits)
    "&cursor="       8 + 256       (auditCursorMaxLength)
    "&action="       8 + 31        (securityJournalActionMaxLength)
    "&userId="       8 + 29        (cuidParamPattern's upper bound)
    ------------------------------
    query           349
    path + query    369           (securityJournalRequestMaxLength)

  The budget is the sum of the field bounds, not a guess with headroom: a query that fits every field
  fits the budget, and one that does not can only be longer because a parameter was duplicated,
  padded or invented. It is measured on the **raw** URL, which is safe here because none of the
  accepted characters (base64url, `.`, alphanumerics) is percent-encoded by a conforming client.
*/
/** `take` is at most `auditLogListMaxTake`; its digits are part of the budget. */
export const securityJournalTakeMaxDigits = String(auditLogListMaxTake).length;
export const securityJournalQueryMaxLength =
  1 + 5 + securityJournalTakeMaxDigits +
  (8 + auditCursorMaxLength) +
  (8 + securityJournalActionMaxLength) +
  (8 + 29);
export const securityJournalRequestMaxLength =
  securityJournalPath.length + securityJournalQueryMaxLength;

/** Pure half of the guard, so the budget is testable without an HTTP context. */
export function isSecurityJournalUrlWithinBudget(url: string): boolean {
  if (url.length > securityJournalRequestMaxLength) return false;
  const separator = url.indexOf('?');
  if (separator === -1) return true;
  if (!url.startsWith(securityJournalPath)) return false;
  return url.length - separator - 1 <= securityJournalQueryMaxLength;
}
