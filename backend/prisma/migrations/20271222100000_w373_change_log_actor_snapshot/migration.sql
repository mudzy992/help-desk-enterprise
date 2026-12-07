-- W3.73 (`BA-clog-09`): the actor of a change log row, captured when the row is
-- written instead of looked up when it is read.
--
-- Two things went wrong before this migration:
--
--   1. `actorUserId` is a foreign key with `onDelete: SetNull`. Deleting an account
--      cleared it, so history kept by that account silently became "nobody";
--   2. the read path joined the live `User` row, so renaming an account rewrote
--      what past history appeared to say.
--
-- The fix is three columns, written by the recorder inside the transaction that
-- performs the mutation: the actor kind (`system` / `user`), a copy of the id that
-- no foreign key can clear, and the display name as it was at that moment.
--
-- No backfill. The values that would fill these columns are exactly the values the
-- defect says we cannot know: the current display name is not the name at the time
-- of the change, and writing it into `actorLabel` would manufacture a claim the
-- row cannot support. Rows written before this migration keep all three columns
-- NULL, which the read path reports as "unknown" — an honest gap, and one that
-- only ever gets smaller.
--
-- `ChangeLog` is append-only since W3.72, so this migration touches no rows: it
-- adds nullable columns and an index, and therefore needs no maintenance session.

ALTER TABLE "ChangeLog" ADD COLUMN IF NOT EXISTS "actorType" TEXT;
ALTER TABLE "ChangeLog" ADD COLUMN IF NOT EXISTS "actorSubject" TEXT;
ALTER TABLE "ChangeLog" ADD COLUMN IF NOT EXISTS "actorLabel" TEXT;

-- Retention and erasure both ask "which rows did this actor write", including
-- after the account is gone — that is a lookup by subject, not by the FK.
CREATE INDEX IF NOT EXISTS "ChangeLog_actorSubject_idx" ON "ChangeLog" ("actorSubject");

COMMENT ON COLUMN "ChangeLog"."actorType" IS
  'W3.73: system|user at write time; NULL = row written before the snapshot existed (unknown, not system).';
COMMENT ON COLUMN "ChangeLog"."actorSubject" IS
  'W3.73: actor id copied off the FK so onDelete:SetNull cannot erase attribution; NOT a live reference.';
COMMENT ON COLUMN "ChangeLog"."actorLabel" IS
  'W3.73: display name at write time. Read paths use this, never User.displayName. Erasure replaces it with a marker.';
