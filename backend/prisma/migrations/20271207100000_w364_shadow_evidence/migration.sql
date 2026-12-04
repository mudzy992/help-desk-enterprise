-- W3.64 (BA-config-versioning-12): a shadow run left no trace. The endpoint computed
-- a diff, returned it, and dropped it; the row kept status VALIDATED forever, so the
-- SHADOW status was dead enum value and "we shadowed this before activating" was a
-- claim nobody could check afterwards - not the operator, not the auditor, not the
-- next administrator.
--
-- The evidence now lives on the version row:
--   shadowedAt, shadowedByUserId  - when and by whom the run happened
--   shadowResult                  - the diff itself plus the acceptance verdict and
--                                   the threshold that produced it
--
-- It lives here rather than in a side table because a version's snapshot never
-- changes after creation: evidence attached to the row cannot drift away from the
-- content it describes. `shadowedBy` is SET NULL on user deletion, like `createdBy`:
-- the run stays, the identity reference follows the retention rules of the identity
-- table.
--
-- Additive and non-destructive: three nullable columns and one nullable foreign key.
-- No row is rewritten, nothing is dropped.

ALTER TABLE "ConfigVersion"
    ADD COLUMN "shadowedAt" TIMESTAMP(3),
    ADD COLUMN "shadowedByUserId" TEXT,
    ADD COLUMN "shadowResult" JSONB;

ALTER TABLE "ConfigVersion"
    ADD CONSTRAINT "ConfigVersion_shadowedByUserId_fkey"
        FOREIGN KEY ("shadowedByUserId") REFERENCES "User" ("id")
        ON DELETE SET NULL ON UPDATE CASCADE;

CREATE INDEX "ConfigVersion_shadowedByUserId_idx"
    ON "ConfigVersion" ("shadowedByUserId");
