-- W3.43 (BA-security-audit-webhook-05): one owning tick per state row.
--
-- The tick used to read the state and write it back with nothing in between, so
-- two concurrent ticks (a stalled job whose BullMQ lock expired, a manual
-- enqueue, two workers after a partition) could lose a counter increment or move
-- the cursor backwards. The lease is the database invariant: only the row's
-- owner may commit, and the lease expires so a crashed tick cannot block the
-- export forever.
--
-- Add-only and nullable: existing state rows keep working and are adoptable by
-- the next tick.

ALTER TABLE "SecurityAuditWebhookState" ADD COLUMN IF NOT EXISTS "lockOwner" TEXT;
ALTER TABLE "SecurityAuditWebhookState" ADD COLUMN IF NOT EXISTS "lockUntil" TIMESTAMP(3);
