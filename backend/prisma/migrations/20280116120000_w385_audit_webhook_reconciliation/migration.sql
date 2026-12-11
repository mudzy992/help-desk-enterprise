-- W3.85 (`BA-security-audit-webhook-10`): the status said "ok" as long as the last
-- POST answered 2xx, which proves nothing about completeness. These columns make
-- the export reconcilable without a database analysis:
--   * lastTickAt / lastTickOutcome - the heartbeat: a cursor that stopped moving is
--     visible as a stale tick, not as a healthy "ok";
--   * lastAttemptedAt / lastAttempted(CreatedAt|Id) - what the last attempt reached,
--     kept on failure too;
--   * rangeDigest / rangeDigestEvents - a digest chained over the ids already
--     exported, so an operator can compare it with what the receiver computed;
--   * destinationFingerprint - a hash of the destination the cursor was built
--     against. A re-pointed receiver changes the fingerprint; the address and the
--     secret never land in the table.
-- All columns are nullable (or defaulted), so existing rows keep their meaning and
-- nothing is backfilled: before this migration the export simply did not record it.
ALTER TABLE "SecurityAuditWebhookState"
  ADD COLUMN "lastTickAt" TIMESTAMP(3),
  ADD COLUMN "lastTickOutcome" TEXT,
  ADD COLUMN "lastAttemptedAt" TIMESTAMP(3),
  ADD COLUMN "lastAttemptedCreatedAt" TIMESTAMP(3),
  ADD COLUMN "lastAttemptedId" TEXT,
  ADD COLUMN "rangeDigest" TEXT,
  ADD COLUMN "rangeDigestEvents" INTEGER NOT NULL DEFAULT 0,
  ADD COLUMN "destinationFingerprint" TEXT;
