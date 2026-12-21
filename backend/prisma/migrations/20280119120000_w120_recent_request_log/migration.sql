-- W1.20 (BA-xcut-28): durable, cross-replica operational recent-log storage.
-- This is additive only; old rows are pruned by the bounded retention worker.
CREATE TABLE "RecentRequestLog" (
    "id" UUID NOT NULL,
    "level" VARCHAR(16) NOT NULL,
    "context" VARCHAR(2000),
    "message" VARCHAR(2000) NOT NULL,
    "requestId" VARCHAR(128),
    "createdAt" TIMESTAMP(3) NOT NULL,
    CONSTRAINT "RecentRequestLog_pkey" PRIMARY KEY ("id")
);

CREATE INDEX "recent_request_log_created_at_id_idx"
    ON "RecentRequestLog"("createdAt", "id");
