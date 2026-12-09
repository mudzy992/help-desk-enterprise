-- W3.49 (`BA-privacy-06`): a download is attempted when the stream starts and
-- completed when it ends. Additive only; existing rows keep their old
-- `downloadCount` and start counting attempts from zero.
ALTER TABLE "PrivacyExport"
  ADD COLUMN "downloadAttempts" INTEGER NOT NULL DEFAULT 0,
  ADD COLUMN "lastDownloadAt" TIMESTAMP(3),
  ADD COLUMN "lastDeliveredAt" TIMESTAMP(3);
