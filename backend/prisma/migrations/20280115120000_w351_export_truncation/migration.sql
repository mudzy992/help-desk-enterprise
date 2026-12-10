-- W3.51 (`BA-privacy-08`): an export that hit its row/byte/time budget is still
-- delivered, but the row must say so - the manifest inside the archive and the
-- operator's list both have to show that the package is incomplete.
ALTER TABLE "PrivacyExport" ADD COLUMN "truncated" BOOLEAN NOT NULL DEFAULT false;
