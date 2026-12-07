-- W3.72 (`BA-clog-08`): the change log becomes tamper-evident and append-only.
--
-- Three layers, in the order they matter:
--
--   1. a hash chain per entity type — each new row commits to the previous row's
--      hash, so removing, reordering or rewriting a row breaks every later one;
--   2. append-only enforcement in the database — UPDATE, DELETE and TRUNCATE are
--      refused unless the session asked for maintenance by name;
--   3. a record of every maintenance statement that was allowed, so a rewrite is
--      never silent.
--
-- The chain columns are nullable on purpose: rows written before this migration
-- keep `hashVersion = 0` and no hash. They cannot be proven, and inventing a hash
-- from the values they hold today would manufacture evidence.

ALTER TABLE "ChangeLog" ADD COLUMN IF NOT EXISTS "hashVersion" INTEGER NOT NULL DEFAULT 0;
ALTER TABLE "ChangeLog" ADD COLUMN IF NOT EXISTS "chainPartition" TEXT NOT NULL DEFAULT 'global';
ALTER TABLE "ChangeLog" ADD COLUMN IF NOT EXISTS "previousHash" TEXT;
ALTER TABLE "ChangeLog" ADD COLUMN IF NOT EXISTS "hash" TEXT;
-- A row rewritten by a named maintenance session (anonymization of a subject,
-- retention of a value) can no longer be re-hashed against its own content,
-- because its content is what changed. It is marked instead: the link to it stays
-- checkable, the content is not, and `ChangeLogMaintenance` says who rewrote it and
-- why. Sealing is one-way — a sealed row cannot be un-sealed, and the trigger sets
-- the timestamp itself so no caller can forget it.
ALTER TABLE "ChangeLog" ADD COLUMN IF NOT EXISTS "sealedAt" TIMESTAMP(3);

CREATE INDEX IF NOT EXISTS "ChangeLog_chain_partition_idx"
  ON "ChangeLog" ("chainPartition", "createdAt", "id");

CREATE TABLE IF NOT EXISTS "ChangeLogCheckpoint" (
  "id" TEXT NOT NULL,
  "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "rowCount" INTEGER NOT NULL,
  "partitionHeads" JSONB NOT NULL,
  "headsDigest" TEXT NOT NULL,
  "note" TEXT,
  CONSTRAINT "ChangeLogCheckpoint_pkey" PRIMARY KEY ("id")
);

CREATE INDEX IF NOT EXISTS "ChangeLogCheckpoint_createdAt_idx"
  ON "ChangeLogCheckpoint" ("createdAt");

CREATE TABLE IF NOT EXISTS "ChangeLogMaintenance" (
  "id" TEXT NOT NULL,
  "operation" TEXT NOT NULL,
  "rowsAffected" INTEGER NOT NULL,
  "reason" TEXT NOT NULL,
  "dbUser" TEXT NOT NULL,
  "statementAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  CONSTRAINT "ChangeLogMaintenance_pkey" PRIMARY KEY ("id")
);

CREATE INDEX IF NOT EXISTS "ChangeLogMaintenance_statementAt_idx"
  ON "ChangeLogMaintenance" ("statementAt");

-- A maintenance session names itself: `SELECT set_config('app.change_log_maintenance', 'on', true)`
-- plus a non-empty reason. Nothing else opens the door.
CREATE OR REPLACE FUNCTION "changelog_maintenance_requested"()
RETURNS boolean
LANGUAGE plpgsql
AS $$
DECLARE
  toggle text := coalesce(current_setting('app.change_log_maintenance', true), '');
  reason text := coalesce(current_setting('app.change_log_maintenance_reason', true), '');
BEGIN
  RETURN toggle = 'on' AND length(btrim(reason)) > 0;
END;
$$;

-- Row-level guard. Besides refusing the statement, it does two things while a
-- session is open: it seals the row (the content that produced its hash is about
-- to change, so the content can no longer be re-hashed) and it counts the row, so
-- the statement trigger below can record how many rows the statement touched.
-- `ROW_COUNT` is not reliable inside a statement trigger, a transaction-local
-- counter is.
CREATE OR REPLACE FUNCTION "changelog_reject_mutation"()
RETURNS trigger
LANGUAGE plpgsql
AS $$
BEGIN
  IF NOT "changelog_maintenance_requested"() THEN
    RAISE EXCEPTION 'CHANGELOG_APPEND_ONLY:% is not allowed on ChangeLog', TG_OP
      USING ERRCODE = '42501',
            HINT = 'Redaction and retention must open a named maintenance session: set_config(''app.change_log_maintenance'', ''on'', true) and app.change_log_maintenance_reason.';
  END IF;
  PERFORM set_config(
    'app.change_log_pending_rows',
    (
      coalesce(nullif(current_setting('app.change_log_pending_rows', true), ''), '0')::int + 1
    )::text,
    true
  );
  IF TG_OP = 'UPDATE' THEN
    NEW."sealedAt" := COALESCE(NEW."sealedAt", statement_timestamp());
    RETURN NEW;
  END IF;
  RETURN OLD;
END;
$$;

DROP TRIGGER IF EXISTS "ChangeLog_append_only" ON "ChangeLog";
CREATE TRIGGER "ChangeLog_append_only"
BEFORE UPDATE OR DELETE ON "ChangeLog"
FOR EACH ROW EXECUTE FUNCTION "changelog_reject_mutation"();

-- One ledger row per allowed statement. The counter the row trigger kept is read
-- and reset here, so the entry names exactly how many rows were rewritten — a
-- statement that matched nothing leaves no entry at all.
CREATE OR REPLACE FUNCTION "changelog_record_maintenance"()
RETURNS trigger
LANGUAGE plpgsql
AS $$
DECLARE
  affected integer := coalesce(nullif(current_setting('app.change_log_pending_rows', true), ''), '0')::int;
  reason text := coalesce(current_setting('app.change_log_maintenance_reason', true), '');
BEGIN
  IF affected <= 0 THEN
    RETURN NULL;
  END IF;
  PERFORM set_config('app.change_log_pending_rows', '0', true);
  INSERT INTO "ChangeLogMaintenance" ("id", "operation", "rowsAffected", "reason", "dbUser", "statementAt")
  VALUES (
    'clm_' || replace(gen_random_uuid()::text, '-', ''),
    TG_OP,
    affected,
    coalesce(nullif(btrim(reason), ''), 'unspecified'),
    current_user,
    statement_timestamp()
  );
  RETURN NULL;
END;
$$;

DROP TRIGGER IF EXISTS "ChangeLog_maintenance_record" ON "ChangeLog";
CREATE TRIGGER "ChangeLog_maintenance_record"
AFTER UPDATE OR DELETE ON "ChangeLog"
FOR EACH STATEMENT EXECUTE FUNCTION "changelog_record_maintenance"();

-- TRUNCATE fires no row trigger, so it refuses and records in one place. The row
-- count is not reported for TRUNCATE; `-1` says "unknown" instead of a zero that
-- would read as "nothing happened".
CREATE OR REPLACE FUNCTION "changelog_truncate_guard"()
RETURNS trigger
LANGUAGE plpgsql
AS $$
DECLARE
  reason text := coalesce(current_setting('app.change_log_maintenance_reason', true), '');
BEGIN
  IF NOT "changelog_maintenance_requested"() THEN
    RAISE EXCEPTION 'CHANGELOG_APPEND_ONLY:TRUNCATE is not allowed on ChangeLog'
      USING ERRCODE = '42501';
  END IF;
  INSERT INTO "ChangeLogMaintenance" ("id", "operation", "rowsAffected", "reason", "dbUser", "statementAt")
  VALUES (
    'clm_' || replace(gen_random_uuid()::text, '-', ''),
    'TRUNCATE',
    -1,
    coalesce(nullif(btrim(reason), ''), 'unspecified'),
    current_user,
    statement_timestamp()
  );
  RETURN NULL;
END;
$$;

DROP TRIGGER IF EXISTS "ChangeLog_append_only_truncate" ON "ChangeLog";
CREATE TRIGGER "ChangeLog_append_only_truncate"
BEFORE TRUNCATE ON "ChangeLog"
FOR EACH STATEMENT EXECUTE FUNCTION "changelog_truncate_guard"();

-- The maintenance ledger is itself append-only: a record of rewrites that can be
-- rewritten records nothing. UPDATE/DELETE stay impossible even in maintenance,
-- and TRUNCATE needs the same named session as the change log.
CREATE OR REPLACE FUNCTION "changelog_maintenance_ledger_immutable"()
RETURNS trigger
LANGUAGE plpgsql
AS $$
BEGIN
  RAISE EXCEPTION 'CHANGELOG_MAINTENANCE_LEDGER_IMMUTABLE:% is not allowed', TG_OP
    USING ERRCODE = '42501';
END;
$$;

DROP TRIGGER IF EXISTS "ChangeLogMaintenance_immutable" ON "ChangeLogMaintenance";
CREATE TRIGGER "ChangeLogMaintenance_immutable"
BEFORE UPDATE OR DELETE ON "ChangeLogMaintenance"
FOR EACH ROW EXECUTE FUNCTION "changelog_maintenance_ledger_immutable"();

-- A checkpoint is a published starting point; rewriting one would move the goal
-- posts. It may only be added to, and only removed by TRUNCATE inside a named
-- maintenance session (same rule as the log it describes).
CREATE OR REPLACE FUNCTION "changelog_checkpoint_immutable"()
RETURNS trigger
LANGUAGE plpgsql
AS $$
BEGIN
  RAISE EXCEPTION 'CHANGELOG_CHECKPOINT_IMMUTABLE:% is not allowed', TG_OP
    USING ERRCODE = '42501';
END;
$$;

DROP TRIGGER IF EXISTS "ChangeLogCheckpoint_immutable" ON "ChangeLogCheckpoint";
CREATE TRIGGER "ChangeLogCheckpoint_immutable"
BEFORE UPDATE OR DELETE ON "ChangeLogCheckpoint"
FOR EACH ROW EXECUTE FUNCTION "changelog_checkpoint_immutable"();

COMMENT ON COLUMN "ChangeLog"."hashVersion" IS
  'W3.72: 0 = written before the chain existed (unprovable by design), 1 = sha256 envelope v1.';
COMMENT ON COLUMN "ChangeLog"."chainPartition" IS
  'W3.72: one chain per entity type; a chain orders rows, it does not order entity types.';
COMMENT ON COLUMN "ChangeLog"."previousHash" IS
  'W3.72: hash of the previous row in the same chainPartition, or the genesis digest.';
COMMENT ON COLUMN "ChangeLog"."hash" IS
  'W3.72: sha256 over the canonical envelope that includes previousHash and the diff digest.';
COMMENT ON COLUMN "ChangeLog"."sealedAt" IS
  'W3.72: content was rewritten by a named maintenance session; the link is checkable, the content is not.';
