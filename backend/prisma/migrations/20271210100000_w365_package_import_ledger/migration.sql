-- W3.65 (BA-config-versioning-13): a configuration package had no identity.
--
-- Export wrote a checksum and (optionally) an HMAC over it, but nothing recorded that a
-- package had already been imported. Uploading the same file twice produced two drafts
-- with the same content and two numbers in the sequence, and the second one looked
-- exactly as legitimate as the first. Anti-replay needs a place to remember, and that
-- place has to be written in the same transaction as the version it produces.
--
--   id                 packageId (format 2) or "checksum:<sha256>" (format 1)
--   checksum           the file's own checksum, so the ledger can be audited alone
--   sourceEnvironment  where it came from, for the source allowlist review
--   sourceVersion      the version number inside the package
--   signature/keyId    how it was proven at the moment it was accepted
--   configVersionId    the DRAFT it produced; unique, one package -> one version
--
-- `importedBy` is SET NULL on user deletion (the ledger outlives the actor, the identity
-- reference follows the identity table's retention rules). `configVersion` is SET NULL
-- for the same reason: deleting a draft must not erase the fact that the package was
-- consumed, otherwise the replay window would reopen.
--
-- Additive and non-destructive: one new table, no existing row is rewritten.

CREATE TABLE "ConfigPackageImport" (
    "id" TEXT NOT NULL,
    "checksum" TEXT NOT NULL,
    "sourceEnvironment" TEXT NOT NULL DEFAULT '',
    "sourceVersion" INTEGER NOT NULL,
    "signature" TEXT NOT NULL,
    "signatureKeyId" TEXT,
    "importedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "importedByUserId" TEXT,
    "configVersionId" TEXT,

    CONSTRAINT "ConfigPackageImport_pkey" PRIMARY KEY ("id")
);

CREATE UNIQUE INDEX "ConfigPackageImport_configVersionId_key"
    ON "ConfigPackageImport" ("configVersionId");

CREATE INDEX "ConfigPackageImport_importedAt_idx"
    ON "ConfigPackageImport" ("importedAt");

CREATE INDEX "ConfigPackageImport_importedByUserId_idx"
    ON "ConfigPackageImport" ("importedByUserId");

CREATE INDEX "ConfigPackageImport_importedByUserId_importedAt_idx"
    ON "ConfigPackageImport" ("importedByUserId", "importedAt");

ALTER TABLE "ConfigPackageImport"
    ADD CONSTRAINT "ConfigPackageImport_importedByUserId_fkey"
        FOREIGN KEY ("importedByUserId") REFERENCES "User" ("id")
        ON DELETE SET NULL ON UPDATE CASCADE;

ALTER TABLE "ConfigPackageImport"
    ADD CONSTRAINT "ConfigPackageImport_configVersionId_fkey"
        FOREIGN KEY ("configVersionId") REFERENCES "ConfigVersion" ("id")
        ON DELETE SET NULL ON UPDATE CASCADE;
