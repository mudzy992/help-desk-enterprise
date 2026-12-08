-- W3.45 (BA-security-audit-webhook-07): the export knows which key it signs with.
--
-- The secret had no identity and no history: a rotation was a blind jump and
-- nothing recorded that it happened. These three columns keep the key *id* (a
-- SHA-256 fingerprint prefix, never the secret), when it changed and how often,
-- so the receiver can be updated without guesswork and an operator can see the
-- rotation that already happened.
--
-- Add-only and nullable: existing rows keep working and record their first
-- rotation on the next tick.

ALTER TABLE "SecurityAuditWebhookState" ADD COLUMN IF NOT EXISTS "activeKeyId" TEXT;
ALTER TABLE "SecurityAuditWebhookState" ADD COLUMN IF NOT EXISTS "keyRotatedAt" TIMESTAMP(3);
ALTER TABLE "SecurityAuditWebhookState" ADD COLUMN IF NOT EXISTS "keyRotationsTotal" INTEGER NOT NULL DEFAULT 0;
