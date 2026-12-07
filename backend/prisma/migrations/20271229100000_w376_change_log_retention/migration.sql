-- W3.76 (`BA-clog-12`): retention becomes possible to run.
--
-- The change log had no index that answers "the rows of these entity classes,
-- older than this instant" — the question a retention policy asks. Every run was a
-- sequential scan plus a sort over the whole table, so the policy could be written
-- but not executed on any installation large enough to need it.
--
-- `(entityType, createdAt, id)` serves the scan and its order (`createdAt, id`,
-- the same pair the chain and the read helper use), so a batch is an index range
-- read rather than a sort of everything.
--
-- No data is touched: this migration only adds an index, and the column is
-- non-null, so it is safe to apply while the application writes.

CREATE INDEX IF NOT EXISTS "ChangeLog_entity_created_at_idx"
  ON "ChangeLog" ("entityType", "createdAt", "id");
