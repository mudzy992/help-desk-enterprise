-- W3.78 (`BA-clog-14`): total order and correlation.
--
-- Three questions the log could not answer before this migration:
--
--   * "in which order did these rows happen?" — `createdAt` orders a partition
--     (the chain bumps it), but across partitions two rows may share a
--     millisecond, and nothing made the order a fact;
--   * "which request wrote this?" — no request id, so a row could not be tied to
--     the access log line that authorized it;
--   * "was this operation already recorded?" — no idempotency key, so a retry
--     wrote a second row.
--
-- Add-only: no column is dropped, no row is rewritten. Rows written before this
-- migration keep `sequence` NULL — their order is not invented after the fact, and
-- the reader says "no sequence" instead of deriving one from a clock.

CREATE SEQUENCE IF NOT EXISTS "ChangeLog_sequence_seq" AS BIGINT START WITH 1 INCREMENT BY 1;

ALTER TABLE "ChangeLog" ADD COLUMN IF NOT EXISTS "sequence" BIGINT;
ALTER TABLE "ChangeLog" ADD COLUMN IF NOT EXISTS "requestId" TEXT;
ALTER TABLE "ChangeLog" ADD COLUMN IF NOT EXISTS "causationId" TEXT;
ALTER TABLE "ChangeLog" ADD COLUMN IF NOT EXISTS "idempotencyKey" TEXT;

-- New rows take the value themselves; a row inserted by code that predates this
-- package still leaves the log ordered rather than unordered.
ALTER TABLE "ChangeLog" ALTER COLUMN "sequence" SET DEFAULT nextval('"ChangeLog_sequence_seq"');

-- One order, one row per value. NULL is not compared, so legacy rows coexist.
CREATE UNIQUE INDEX IF NOT EXISTS "ChangeLog_sequence_key" ON "ChangeLog" ("sequence");

-- One idempotent operation, one row per entity class. PostgreSQL treats NULLs as
-- distinct in a unique index, so rows that never claimed a key are unaffected.
CREATE UNIQUE INDEX IF NOT EXISTS "ChangeLog_entity_idempotency_idx"
  ON "ChangeLog" ("entityType", "idempotencyKey");

-- "What did this request do?" — answered in sequence order, without a sort.
CREATE INDEX IF NOT EXISTS "ChangeLog_request_idx" ON "ChangeLog" ("requestId", "sequence");
