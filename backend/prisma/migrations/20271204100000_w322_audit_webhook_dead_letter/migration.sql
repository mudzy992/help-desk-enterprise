-- W3.22 (BA-security-audit-webhook-01): the give-up after a long outage used to
-- move the cursor past the backlog and keep only a counter, so the events were
-- gone from the export with nothing left to replay.
--
-- This migration is additive and idempotent for existing installations: the
-- state row keeps its values (three new counters start at zero) and the new
-- table starts empty. Nothing is rewritten and no row is deleted.
CREATE TYPE "SecurityAuditWebhookDeadLetterState" AS ENUM ('PENDING', 'REPLAYED', 'EXPIRED');

ALTER TABLE "SecurityAuditWebhookState"
    ADD COLUMN "quarantinedTotal" INTEGER NOT NULL DEFAULT 0,
    ADD COLUMN "replayedTotal" INTEGER NOT NULL DEFAULT 0,
    ADD COLUMN "expiredTotal" INTEGER NOT NULL DEFAULT 0;

-- One row per skipped cursor range. `rangeKey` is the natural key
-- (`<fromId>..<toId>`), so a tick that crashes between the quarantine write and
-- the cursor move cannot quarantine the same range twice on retry.
CREATE TABLE "SecurityAuditWebhookDeadLetter" (
    "id" TEXT NOT NULL,
    "rangeKey" TEXT NOT NULL,
    "fromCreatedAt" TIMESTAMP(3) NOT NULL,
    "fromId" TEXT NOT NULL,
    "toCreatedAt" TIMESTAMP(3) NOT NULL,
    "toId" TEXT NOT NULL,
    "eventCount" INTEGER NOT NULL,
    "firstEventId" TEXT NOT NULL,
    "lastEventId" TEXT NOT NULL,
    "state" "SecurityAuditWebhookDeadLetterState" NOT NULL DEFAULT 'PENDING',
    "reason" TEXT NOT NULL,
    "lastErrorCode" TEXT NOT NULL,
    "quarantinedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "expiresAt" TIMESTAMP(3) NOT NULL,
    "replayAttempts" INTEGER NOT NULL DEFAULT 0,
    "replayedAt" TIMESTAMP(3),
    "replayedEvents" INTEGER,
    "missingEvents" INTEGER,

    CONSTRAINT "SecurityAuditWebhookDeadLetter_pkey" PRIMARY KEY ("id")
);

CREATE UNIQUE INDEX "SecurityAuditWebhookDeadLetter_rangeKey_key"
    ON "SecurityAuditWebhookDeadLetter"("rangeKey");

CREATE INDEX "SecurityAuditWebhookDeadLetter_state_quarantinedAt_idx"
    ON "SecurityAuditWebhookDeadLetter"("state", "quarantinedAt");

CREATE INDEX "SecurityAuditWebhookDeadLetter_state_expiresAt_idx"
    ON "SecurityAuditWebhookDeadLetter"("state", "expiresAt");

-- The counters are monotonic; the delivery only ever adds to them.
ALTER TABLE "SecurityAuditWebhookState"
    ADD CONSTRAINT "SecurityAuditWebhookState_quarantine_counters_non_negative"
    CHECK ("quarantinedTotal" >= 0 AND "replayedTotal" >= 0 AND "expiredTotal" >= 0) NOT VALID;

ALTER TABLE "SecurityAuditWebhookDeadLetter"
    ADD CONSTRAINT "SecurityAuditWebhookDeadLetter_event_count_positive"
    CHECK ("eventCount" > 0) NOT VALID,
    ADD CONSTRAINT "SecurityAuditWebhookDeadLetter_replay_attempts_non_negative"
    CHECK ("replayAttempts" >= 0) NOT VALID;
