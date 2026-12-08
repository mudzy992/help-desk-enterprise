/*
  W3.42 (`BA-security-audit-webhook-04`): the settle window was a wall clock.

  A tick exported every row with `createdAt <= now - 10s` and moved the cursor to
  the last one. A transaction that had been open for longer than ten seconds
  wrote its audit row with `createdAt = now()` — in Postgres that is the
  **transaction start**, not the commit — and committed only afterwards. By then
  the cursor was already past that timestamp, so the row was never exported, and
  nothing in the state said so.

  Ten seconds is a heuristic about commit order. This module replaces it with a
  bound that is a fact:

  - every write to `audit_log` carries `createdAt = now()` = the moment its
    transaction started;
  - a transaction that is still open at the moment of the snapshot can therefore
    only ever produce rows with `createdAt >= min(xact_start)` over the open
    transactions;
  - so a row with `createdAt` below that instant cannot be overtaken by a later
    commit. That instant is the horizon.

  `oldestOpenTransactionStart` is read from `pg_stat_activity` (see the Prisma
  store), and the horizon is `min(now - settle, oldestOpenTransactionStart)`:
  the wall clock stays as the *floor* for clock skew and for the moment no
  transaction is open at all, the open-transaction bound only ever makes the
  window **older** — never newer.

  The boundary is strict by one millisecond: a row inserted by a transaction
  that started exactly at the horizon (same millisecond) must stay after the
  cursor, not at it. Excluding the horizon itself costs one extra tick and
  removes the only millisecond in which a late row could tie with an exported
  one on `createdAt` and lose the `id` tie-break.

  Residual assumption, stated rather than hidden: `pg_stat_activity` shows
  `xact_start` for other sessions only to a role with `pg_read_all_stats`. The
  store reports those sessions as `unreadable`; when any exist the delivery logs
  a warning instead of pretending the horizon is complete. The guarantee holds
  when every writer of `audit_log` uses the application's database role, which
  is how the backend connects.
*/

export type AuditWebhookOpenTransactions = {
  /** Oldest `xact_start` over the other sessions of this database, or null. */
  readonly oldest: Date | null;
  /** Other sessions whose transaction start the role cannot read. */
  readonly unreadable: number;
};

export const noOpenTransactions: AuditWebhookOpenTransactions = Object.freeze({
  oldest: null,
  unreadable: 0,
});

export type AuditWebhookSettleInput = {
  readonly now: Date;
  readonly settleMilliseconds: number;
  readonly openTransactions: AuditWebhookOpenTransactions;
};

/**
 * The newest `createdAt` a batch may contain: rows at or before it are settled,
 * rows after it may still be overtaken by a late commit.
 */
export function resolveAuditWebhookSettledBefore(input: AuditWebhookSettleInput): Date {
  const wallClock = input.now.getTime() - input.settleMilliseconds;
  const oldest = input.openTransactions.oldest;
  if (oldest === null) {
    return new Date(wallClock);
  }
  // One millisecond back: the open transaction's own rows carry exactly this
  // `createdAt`, and they are not settled yet.
  return new Date(Math.min(wallClock, oldest.getTime() - 1));
}
