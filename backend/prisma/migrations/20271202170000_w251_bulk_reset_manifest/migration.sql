-- W2.51 (`BA-security-07`): bulk password reset had no durable operation record.
-- The only trace of a partial run was the HTTP counters and a warning line, so a
-- restart or a lost response erased which accounts still needed their block, and
-- the manual repeat was an unprovable workaround. The manifest below records the
-- run and one row per target **before** the first block is attempted, so a worker
-- can resume it and an operator can read a terminal status without PII:
-- `userId` stays internal and the API exposes `subjectHash`.
CREATE TABLE "BulkPasswordResetRun" (
    "id" TEXT NOT NULL,
    "status" VARCHAR(16) NOT NULL,
    "actorUserId" TEXT NOT NULL,
    "stepUpMethod" VARCHAR(16),
    "eligibleUsers" INTEGER NOT NULL DEFAULT 0,
    "changedUsers" INTEGER NOT NULL DEFAULT 0,
    "revokedSessions" INTEGER NOT NULL DEFAULT 0,
    "failedUsers" INTEGER NOT NULL DEFAULT 0,
    "pendingUsers" INTEGER NOT NULL DEFAULT 0,
    "skippedUsers" INTEGER NOT NULL DEFAULT 0,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,
    "completedAt" TIMESTAMP(3),
    CONSTRAINT "BulkPasswordResetRun_pkey" PRIMARY KEY ("id")
);

CREATE INDEX "BulkPasswordResetRun_status_createdAt_idx" ON "BulkPasswordResetRun"("status", "createdAt");

CREATE TABLE "BulkPasswordResetTarget" (
    "id" TEXT NOT NULL,
    "runId" TEXT NOT NULL,
    "userId" TEXT NOT NULL,
    "subjectHash" CHAR(64) NOT NULL,
    "status" VARCHAR(16) NOT NULL,
    "attempts" INTEGER NOT NULL DEFAULT 0,
    "nextAttemptAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "lastError" VARCHAR(200),
    "flagged" BOOLEAN NOT NULL DEFAULT false,
    "sessions" INTEGER NOT NULL DEFAULT 0,
    "acceleratorPending" BOOLEAN NOT NULL DEFAULT false,
    "acceleratorAttempts" INTEGER NOT NULL DEFAULT 0,
    "blockedAt" TIMESTAMP(3),
    "finishedAt" TIMESTAMP(3),
    CONSTRAINT "BulkPasswordResetTarget_pkey" PRIMARY KEY ("id")
);

CREATE UNIQUE INDEX "BulkPasswordResetTarget_runId_userId_key" ON "BulkPasswordResetTarget"("runId", "userId");
CREATE INDEX "BulkPasswordResetTarget_status_nextAttemptAt_idx" ON "BulkPasswordResetTarget"("status", "nextAttemptAt");

ALTER TABLE "BulkPasswordResetTarget" ADD CONSTRAINT "BulkPasswordResetTarget_runId_fkey" FOREIGN KEY ("runId") REFERENCES "BulkPasswordResetRun"("id") ON DELETE CASCADE ON UPDATE CASCADE;
