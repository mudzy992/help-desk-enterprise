-- W3.86 (`BA-security-audit-webhook-11`): the export's cumulative counters were
-- `INTEGER`, i.e. a ceiling of 2 147 483 647 events / attempts / quarantined ranges
-- on a counter whose only job is to be exact. The failure mode was not a wrong
-- number in a corner: the increment itself errors, so the state row stops being
-- written and the cursor with it.
--
-- Widening to BIGINT is value-preserving and takes no lock beyond the table's own
-- (ACCESS EXCLUSIVE for the rewrite on old PostgreSQL, brief on current ones); no
-- row is read, rewritten or dropped, and every existing value keeps its meaning.
-- `rangeDigestEvents` and `keyRotationsTotal` are widened in the same statement
-- because they are the same kind of counter and would have the same ceiling.
--
-- `USING` is not needed: int4 -> int8 is an implicit widening cast in PostgreSQL.
ALTER TABLE "SecurityAuditWebhookState"
  ALTER COLUMN "sentTotal" TYPE BIGINT,
  ALTER COLUMN "failedTotal" TYPE BIGINT,
  ALTER COLUMN "droppedTotal" TYPE BIGINT,
  ALTER COLUMN "quarantinedTotal" TYPE BIGINT,
  ALTER COLUMN "replayedTotal" TYPE BIGINT,
  ALTER COLUMN "expiredTotal" TYPE BIGINT,
  ALTER COLUMN "keyRotationsTotal" TYPE BIGINT,
  ALTER COLUMN "rangeDigestEvents" TYPE BIGINT;
