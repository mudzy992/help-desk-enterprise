-- W3.27 (BA-config-versioning-04): parallel activation had no lock, no CAS and no
-- database invariant. `ConfigVersion.status` is a free column, so two activations
-- that both read "the active version is X" could each promote their own candidate
-- and commit, leaving two ACTIVE rows. Everything downstream (`findActive()` is a
-- `findFirst`, rollback resolves "the previous version") then behaves randomly.
--
-- Two parts:
--   1. repair: if duplicates already exist, keep the newest one ACTIVE and demote
--      the rest to VALIDATED (they were validated to be activatable, and the
--      demotion is what the old code intended to do to a superseded version);
--   2. invariant: a partial unique index that makes a second ACTIVE row impossible
--      for every writer, including psql and future code paths that forget the lock.
--
-- Non-destructive: no rows are dropped; one column value changes on at most the
-- duplicate ACTIVE rows, and a new index is added.

WITH ranked AS (
    SELECT
        "id",
        ROW_NUMBER() OVER (
            ORDER BY "activatedAt" DESC NULLS LAST, "version" DESC
        ) AS "position"
    FROM "ConfigVersion"
    WHERE "status" = 'ACTIVE'
)
UPDATE "ConfigVersion" AS "version"
SET "status" = 'VALIDATED'
FROM ranked
WHERE "version"."id" = ranked."id"
  AND ranked."position" > 1;

CREATE UNIQUE INDEX "ConfigVersion_single_active"
    ON "ConfigVersion" ("status")
    WHERE "status" = 'ACTIVE';
