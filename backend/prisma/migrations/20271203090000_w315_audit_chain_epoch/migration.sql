-- W3.15 (BA-privacy-04): an audit redaction rewrites hashes of the redacted rows
-- and of every later row in their partitions. Record the rewrite itself.
--
-- Additive only: two new tables, no column changes on "AuditLog", so existing
-- rows keep verifying exactly as before. A rewrite that is not described by an
-- epoch row is now visible as tampering instead of being indistinguishable from
-- a legitimate redaction.

CREATE TABLE "AuditChainEpoch" (
    "id" TEXT NOT NULL,
    "sequence" SERIAL NOT NULL,
    "kind" VARCHAR(24) NOT NULL,
    "erasureId" TEXT,
    "actorUserId" TEXT,
    "redactedCount" INTEGER NOT NULL,
    "sealedCount" INTEGER NOT NULL,
    "preHeads" JSONB NOT NULL,
    "postHeads" JSONB NOT NULL,
    "preHeadsDigest" TEXT NOT NULL,
    "postHeadsDigest" TEXT NOT NULL,
    "firstRowId" TEXT NOT NULL,
    "lastRowId" TEXT NOT NULL,
    "anchoredAt" TIMESTAMP(3),
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "AuditChainEpoch_pkey" PRIMARY KEY ("id")
);

CREATE UNIQUE INDEX "AuditChainEpoch_sequence_key" ON "AuditChainEpoch"("sequence");
CREATE INDEX "AuditChainEpoch_createdAt_idx" ON "AuditChainEpoch"("createdAt");

CREATE TABLE "AuditChainEpochEntry" (
    "id" TEXT NOT NULL,
    "epochId" TEXT NOT NULL,
    "rowId" TEXT NOT NULL,
    "ordinal" INTEGER NOT NULL,
    "previousHash" TEXT,
    "previousRowHash" TEXT NOT NULL,
    "hashVersion" INTEGER NOT NULL,
    "previousRedactedAt" TIMESTAMP(3),

    CONSTRAINT "AuditChainEpochEntry_pkey" PRIMARY KEY ("id")
);

CREATE UNIQUE INDEX "AuditChainEpochEntry_epochId_rowId_key" ON "AuditChainEpochEntry"("epochId", "rowId");
CREATE INDEX "AuditChainEpochEntry_rowId_idx" ON "AuditChainEpochEntry"("rowId");
CREATE INDEX "AuditChainEpochEntry_epochId_ordinal_idx" ON "AuditChainEpochEntry"("epochId", "ordinal");

ALTER TABLE "AuditChainEpochEntry" ADD CONSTRAINT "AuditChainEpochEntry_epochId_fkey"
    FOREIGN KEY ("epochId") REFERENCES "AuditChainEpoch"("id") ON DELETE CASCADE ON UPDATE CASCADE;
