-- W1.17 (`BA-xcut-25`): dedicated durable state for generic CLI checkpoint/resume.
--
-- Owner-approved one-off chronology exception (2026-10-29): all existing
-- migrations are immutable, and the latest prefix is 20280117120000. The
-- repository gate therefore records this migration after that prefix rather than
-- backdating or renaming applied migrations. The exact exception is pinned in
-- ops/migrations/timeline-baseline.json; no general future-prefix allowance is
-- introduced.
--
-- The operation row is the CAS-protected current head; each progress event is
-- append-only. A domain chunk, operation-head update, checkpoint event and CLI
-- audit event are committed in one transaction by the shared store. No raw input,
-- actor identifier, reason or secret is stored here; only target/input identity,
-- hashes, aggregate counts and a bounded command-owned cursor are persisted.

CREATE TYPE "CliOperationStatus" AS ENUM ('RUNNING', 'CHECKPOINTED', 'COMPLETED', 'FAILED');

CREATE TABLE "CliOperationCheckpoint" (
  "operationId" UUID NOT NULL,
  "command" VARCHAR(64) NOT NULL,
  "commandVersion" INTEGER NOT NULL,
  "environment" VARCHAR(32) NOT NULL,
  "targetFingerprint" VARCHAR(12) NOT NULL,
  "inputManifestDigest" VARCHAR(64) NOT NULL,
  "stateManifestDigest" VARCHAR(64) NOT NULL,
  "status" "CliOperationStatus" NOT NULL DEFAULT 'RUNNING',
  "checkpointSequence" INTEGER NOT NULL DEFAULT 0,
  "cursor" JSONB NOT NULL DEFAULT '{}',
  "progress" INTEGER NOT NULL DEFAULT 0,
  "counts" JSONB NOT NULL DEFAULT '{}',
  "attempts" INTEGER NOT NULL DEFAULT 1,
  "leaseToken" UUID,
  "leaseExpiresAt" TIMESTAMP(3),
  "failureCode" VARCHAR(64),
  "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "updatedAt" TIMESTAMP(3) NOT NULL,
  "finishedAt" TIMESTAMP(3),
  CONSTRAINT "CliOperationCheckpoint_pkey" PRIMARY KEY ("operationId"),
  CONSTRAINT "CliOperationCheckpoint_command_check" CHECK ("command" ~ '^[a-z0-9][a-z0-9:-]{0,63}$'),
  CONSTRAINT "CliOperationCheckpoint_commandVersion_check" CHECK ("commandVersion" > 0),
  CONSTRAINT "CliOperationCheckpoint_environment_check" CHECK ("environment" IN ('development', 'staging', 'production')),
  CONSTRAINT "CliOperationCheckpoint_targetFingerprint_check" CHECK ("targetFingerprint" ~ '^[a-f0-9]{12}$'),
  CONSTRAINT "CliOperationCheckpoint_inputDigest_check" CHECK ("inputManifestDigest" ~ '^[a-f0-9]{64}$'),
  CONSTRAINT "CliOperationCheckpoint_stateDigest_check" CHECK ("stateManifestDigest" ~ '^[a-f0-9]{64}$'),
  CONSTRAINT "CliOperationCheckpoint_progress_check" CHECK ("checkpointSequence" >= 0 AND "progress" >= 0 AND "attempts" >= 1),
  CONSTRAINT "CliOperationCheckpoint_counts_check" CHECK (jsonb_typeof("counts") = 'object' AND pg_column_size("counts") <= 16384),
  CONSTRAINT "CliOperationCheckpoint_cursor_check" CHECK (jsonb_typeof("cursor") = 'object' AND pg_column_size("cursor") <= 16384),
  CONSTRAINT "CliOperationCheckpoint_lease_check" CHECK (
    ("status" = 'RUNNING' AND "leaseToken" IS NOT NULL AND "leaseExpiresAt" IS NOT NULL)
    OR ("status" <> 'RUNNING' AND "leaseToken" IS NULL AND "leaseExpiresAt" IS NULL)
  ),
  CONSTRAINT "CliOperationCheckpoint_finished_check" CHECK (
    ("status" IN ('COMPLETED', 'FAILED') AND "finishedAt" IS NOT NULL)
    OR ("status" IN ('RUNNING', 'CHECKPOINTED') AND "finishedAt" IS NULL)
  )
);

CREATE TABLE "CliOperationCheckpointEvent" (
  "operationId" UUID NOT NULL,
  "sequence" INTEGER NOT NULL,
  "cursor" JSONB NOT NULL,
  "progress" INTEGER NOT NULL,
  "counts" JSONB NOT NULL,
  "beforeManifestDigest" VARCHAR(64) NOT NULL,
  "afterManifestDigest" VARCHAR(64) NOT NULL,
  "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  CONSTRAINT "CliOperationCheckpointEvent_pkey" PRIMARY KEY ("operationId", "sequence"),
  CONSTRAINT "CliOperationCheckpointEvent_operationId_fkey" FOREIGN KEY ("operationId")
    REFERENCES "CliOperationCheckpoint"("operationId") ON DELETE RESTRICT ON UPDATE CASCADE,
  CONSTRAINT "CliOperationCheckpointEvent_sequence_check" CHECK ("sequence" > 0 AND "progress" >= 0),
  CONSTRAINT "CliOperationCheckpointEvent_counts_check" CHECK (jsonb_typeof("counts") = 'object' AND pg_column_size("counts") <= 16384),
  CONSTRAINT "CliOperationCheckpointEvent_cursor_check" CHECK (jsonb_typeof("cursor") = 'object' AND pg_column_size("cursor") <= 16384),
  CONSTRAINT "CliOperationCheckpointEvent_beforeDigest_check" CHECK ("beforeManifestDigest" ~ '^[a-f0-9]{64}$'),
  CONSTRAINT "CliOperationCheckpointEvent_afterDigest_check" CHECK ("afterManifestDigest" ~ '^[a-f0-9]{64}$')
);

CREATE INDEX "cli_op_checkpoint_lease_idx" ON "CliOperationCheckpoint"("status", "leaseExpiresAt");
CREATE INDEX "cli_op_checkpoint_target_idx" ON "CliOperationCheckpoint"("command", "environment", "targetFingerprint", "createdAt");
CREATE INDEX "cli_op_checkpoint_event_created_idx" ON "CliOperationCheckpointEvent"("createdAt");

-- Owner retention decision (2026-10-29): terminal operations and their complete
-- event history are retained for at least 365 days from finishedAt. RUNNING and
-- CHECKPOINTED operations are not purge-eligible. This migration defines no purge
-- path, so records remain longer until a separately reviewed and approved cleanup
-- mechanism exists. Ordinary application writes cannot rewrite or delete events.
CREATE FUNCTION "prevent_cli_operation_checkpoint_event_mutation"() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
  RAISE EXCEPTION 'CLI_CHECKPOINT_EVENT_IMMUTABLE';
END;
$$;

CREATE TRIGGER "cli_operation_checkpoint_event_immutable"
BEFORE UPDATE OR DELETE ON "CliOperationCheckpointEvent"
FOR EACH ROW EXECUTE FUNCTION "prevent_cli_operation_checkpoint_event_mutation"();
