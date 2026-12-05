-- W3.67 (BA-config-versioning-15): a snapshot had no fingerprint and no size budget.
--
-- `ConfigVersion.snapshot` is JSONB written once and read for years: by the list, the
-- diff, the apply plan, shadow, activation, rollback and export. Nothing in the row
-- said what it contained, so a row edited outside the application (manual SQL, a
-- partial restore, a corrupted page) was indistinguishable from a genuine one - the
-- parser checks shape, not provenance - and an installation that grew an unbounded
-- settings map made every one of those reads a multi-megabyte operation.
--
--   snapshotHash   SHA-256 over the canonical serialization (keys sorted), written in
--                  the same statement as the snapshot. Recomputed on read; a mismatch
--                  is CONFIG_SNAPSHOT_CORRUPTED and the row is never applied.
--   snapshotBytes  canonical UTF-8 size; the write budget (8 MiB) and the diff budget
--                  read it without serializing the JSON.
--
-- Both are nullable on purpose: rows written before this migration have no hash and are
-- reported as `untracked` until `npm run cli:config-version-snapshots -- backfill` fills
-- them. Guessing a hash for existing rows would defeat the point of having one.
--
-- Additive and non-destructive: two nullable columns and two CHECK constraints. No row
-- is rewritten, nothing is dropped.

ALTER TABLE "ConfigVersion"
    ADD COLUMN "snapshotHash" TEXT,
    ADD COLUMN "snapshotBytes" INTEGER;

-- A hash is either absent or a full SHA-256 in lowercase hex; a size is never negative.
-- The constraints are the database's half of the contract: the application writes both
-- columns itself, and a writer that skips the checks (manual SQL, an older build) is
-- refused rather than allowed to store a hash nothing can match.
ALTER TABLE "ConfigVersion"
    ADD CONSTRAINT "ConfigVersion_snapshotHash_format"
        CHECK ("snapshotHash" IS NULL OR "snapshotHash" ~ '^[0-9a-f]{64}$'),
    ADD CONSTRAINT "ConfigVersion_snapshotBytes_nonnegative"
        CHECK ("snapshotBytes" IS NULL OR "snapshotBytes" >= 0);
