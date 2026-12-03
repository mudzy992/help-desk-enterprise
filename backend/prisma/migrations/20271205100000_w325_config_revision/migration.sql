-- W3.25 (BA-settings-02): the process-local settings snapshot (a WeakMap with a
-- 5 s TTL) meant two API instances could enforce different security policy, and
-- the realtime `settings.updated` event only reached sockets on the instance
-- that wrote the change.
--
-- This migration adds one row that makes the settings table versioned: every
-- committed settings write bumps `revision` inside the same transaction, so an
-- instance can tell whether its cache is behind with a single indexed read, and
-- the realtime bridge can carry a number instead of a hope.
--
-- Additive and idempotent: the table starts at revision 1 and nothing existing
-- is rewritten.
CREATE TABLE "ConfigRevision" (
    "id" TEXT NOT NULL,
    "revision" BIGINT NOT NULL DEFAULT 1,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "ConfigRevision_pkey" PRIMARY KEY ("id")
);

INSERT INTO "ConfigRevision" ("id", "revision", "updatedAt")
VALUES ('settings', 1, CURRENT_TIMESTAMP)
ON CONFLICT ("id") DO NOTHING;
