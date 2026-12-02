-- W3.14 (BA-privacy-03): the retention lease needs a fencing token on the run row.
--
-- Additive and nullable: existing runs keep `NULL`, which means "written before
-- fencing existed" — no backfill, and no row becomes unwritable retroactively.
ALTER TABLE "RetentionRun" ADD COLUMN "leaseToken" VARCHAR(64);
