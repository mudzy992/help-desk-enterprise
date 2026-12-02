-- W3.13 (BA-privacy-02): a durable per-phase manifest for one erasure.
--
-- Additive only: the table records what each phase did, so a run that stopped
-- mid-flight can be resumed at the open phase and can no longer report `FAILED`
-- for a subject whose sessions, memberships or texts were already erased. The
-- `PrivacyErasure.status` column is a varchar, so `PARTIAL` needs no type change.

CREATE TABLE "PrivacyErasureStep" (
    "id" TEXT NOT NULL,
    "erasureId" TEXT NOT NULL,
    "stepKey" VARCHAR(40) NOT NULL,
    "status" VARCHAR(16) NOT NULL,
    "attempts" INTEGER NOT NULL DEFAULT 0,
    "detail" JSONB,
    "error" VARCHAR(1000),
    "startedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "finishedAt" TIMESTAMP(3),
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "PrivacyErasureStep_pkey" PRIMARY KEY ("id")
);

CREATE UNIQUE INDEX "PrivacyErasureStep_erasureId_stepKey_key" ON "PrivacyErasureStep"("erasureId", "stepKey");
CREATE INDEX "PrivacyErasureStep_status_idx" ON "PrivacyErasureStep"("status");

ALTER TABLE "PrivacyErasureStep" ADD CONSTRAINT "PrivacyErasureStep_erasureId_fkey"
    FOREIGN KEY ("erasureId") REFERENCES "PrivacyErasure"("id") ON DELETE CASCADE ON UPDATE CASCADE;
