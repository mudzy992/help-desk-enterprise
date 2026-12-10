/**
 * W3.48 (`BA-privacy-05`): the manifest against a real PostgreSQL and a real
 * filesystem. Runs only when PRIVACY_IT_DATABASE_URL points at a migrated,
 * disposable database.
 *
 * What a database (and not a fake) has to prove here:
 *  - retention commits the intent rows and the row deletion in one transaction,
 *    so a reader never sees a row without its blob's manifest entry;
 *  - the export row keeps saying READY (not EXPIRED) until the unlink worked;
 *  - the lease is single-writer: two reconcilers on one row process it once;
 *  - a quarantined row is still there to be looked at.
 */
import { randomUUID } from "node:crypto";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { PrismaPg } from "@prisma/adapter-pg";
import { PrismaClient } from "../../../generated/prisma/client";
import { DiskTicketAttachmentStorage } from "../../tickets/attachments/disk-ticket-attachment-storage";
import { AttachmentDeletionReconciler } from "../../tickets/attachments/attachment-deletion-reconciler.service";
import { PrivacyExportService } from "../export/export.service";
import { createRetentionExecutors } from "../retention/retention-executors";
import { PrivacyDeletionReconciler } from "./privacy-deletion-reconciler.service";

const url = process.env.PRIVACY_IT_DATABASE_URL;
const describeIfDatabase = url ? describe : describe.skip;
const day = 86_400_000;

describeIfDatabase("privacy deletion manifest (integration)", () => {
  jest.setTimeout(120_000);
  let prisma: PrismaClient;
  let uploadRoot: string;
  let exportRoot: string;
  let storage: DiskTicketAttachmentStorage;
  let service: PrivacyExportService;
  let reconciler: PrivacyDeletionReconciler;
  const stamp = Date.now();
  const ids: Record<string, string> = {};

  const exportRow = async (
    status: string,
    expiresAt: Date,
    storageKey: string | null,
  ) =>
    prisma.privacyExport.create({
      data: {
        subjectUserId: ids.subject,
        status,
        expiresAt,
        storageKey,
        requestedByUserId: ids.dpo,
      },
    });

  beforeAll(async () => {
    process.env.PRIVACY_EXPORT_KEY = "integration-export-key-0123456789";
    prisma = new PrismaClient({
      adapter: new PrismaPg({ connectionString: url! }),
    });
    uploadRoot = mkdtempSync(path.join(tmpdir(), "privacy-deletion-it-"));
    exportRoot = path.join(uploadRoot, "privacy-exports");
    mkdirSync(exportRoot, { recursive: true });
    storage = new DiskTicketAttachmentStorage(uploadRoot);
    const loader = {
      load: async () => ({
        exportIncludeAttachmentsDefault: true,
        exportMaxAttachmentBytes: 1024,
        exportLinkValidDays: 7,
        exportMaxRows: 50_000,
        exportMaxContentBytes: 50 * 1024 * 1024,
        exportMaxBuildMs: 10 * 60_000,
      }),
    };
    service = new PrivacyExportService(
      prisma as never,
      loader as never,
      storage,
      exportRoot,
    );
    reconciler = new PrivacyDeletionReconciler(prisma as never, exportRoot, {
      remove: jest.fn(),
    } as never);

    const unit = await prisma.organizationalUnit.create({
      data: {
        name: "U",
        type: "DIRECTORATE",
        distinguishedName: `OU=D${stamp}`,
        ouPath: `/d${stamp}`,
      },
    });
    const category = await prisma.serviceCategory.create({
      data: { name: "C", slug: `dc${stamp}` },
    });
    const svc = await prisma.service.create({
      data: { name: "S", slug: `ds${stamp}`, categoryId: category.id },
    });
    const form = await prisma.formVersion.create({
      data: { serviceId: svc.id, version: 1, schema: {} },
    });
    const dpo = await prisma.user.create({
      data: { email: `dpo${stamp}@x.ba`, displayName: "DPO" },
    });
    const subject = await prisma.user.create({
      data: { email: `sub${stamp}@x.ba`, displayName: "Subjekt" },
    });
    Object.assign(ids, {
      unit: unit.id,
      svc: svc.id,
      form: form.id,
      dpo: dpo.id,
      subject: subject.id,
    });
  });

  afterAll(async () => {
    await prisma.$disconnect();
    rmSync(uploadRoot, { recursive: true, force: true });
  });

  it("retention deletes rows and queues blobs in one transaction, and the disk follows", async () => {
    const ticket = await prisma.ticket.create({
      data: {
        ticketNumber: `D-${stamp}`,
        title: "Starateljski tiket",
        description: "Opis",
        formData: {},
        priority: "LOW",
        impact: "LOW",
        urgency: "LOW",
        originUnitId: ids.unit,
        serviceId: ids.svc,
        formVersionId: ids.form,
        requesterId: ids.subject,
        status: "CLOSED",
        closedAt: new Date(Date.now() - 400 * day),
      },
    });
    const paths = [`tickets/${ticket.id}/a.bin`, `tickets/${ticket.id}/b.bin`];
    mkdirSync(path.join(uploadRoot, "tickets", ticket.id), { recursive: true });
    for (const storagePath of paths)
      writeFileSync(path.join(uploadRoot, storagePath), "tajna");
    const attachmentIds: string[] = [];
    for (const storagePath of paths) {
      const row = await prisma.ticketAttachment.create({
        data: {
          ticketId: ticket.id,
          uploadedByUserId: ids.subject,
          originalName: "a.bin",
          storagePath,
          mimeType: "application/octet-stream",
          extension: "bin",
          sizeBytes: 5,
          classification: "INTERNAL",
        },
      });
      attachmentIds.push(row.id);
    }

    const executors = createRetentionExecutors(
      prisma as never,
      storage as never,
    );
    const result = await executors.attachments.executeBatch(new Date());
    expect(result.items).toBe(2);
    expect(result.failures).toBe(0);

    // Rows gone, blobs still there, one manifest row per blob.
    expect(
      await prisma.ticketAttachment.count({
        where: { id: { in: attachmentIds } },
      }),
    ).toBe(0);
    const purged = await prisma.ticket.findUniqueOrThrow({
      where: { id: ticket.id },
    });
    expect(purged.attachmentsPurgedAt).not.toBeNull();
    for (const storagePath of paths)
      expect(existsSync(path.join(uploadRoot, storagePath))).toBe(true);
    const intents = await prisma.storageWriteIntent.findMany({
      where: {
        namespace: "ticket.attachment.delete",
        key: { in: attachmentIds },
      },
    });
    expect(intents).toHaveLength(2);
    expect(intents.every((row) => row.status === "PENDING_PROMOTION")).toBe(
      true,
    );

    // The attachments' own reconciler finishes the job (the privacy reconciler
    // deliberately does not touch that namespace).
    const attachmentReconciler = new AttachmentDeletionReconciler(
      prisma as never,
      storage as never,
    );
    while (await attachmentReconciler.reconcileOne()) {
      // one row per pass
    }
    for (const storagePath of paths)
      expect(existsSync(path.join(uploadRoot, storagePath))).toBe(false);
  });

  it("marks an export EXPIRED only once the file is really gone", async () => {
    const row = await exportRow("READY", new Date(Date.now() - day), null);
    const file = path.join(exportRoot, `${row.id}.hdx`);
    writeFileSync(file, "kriptirani izvoz");
    await prisma.privacyExport.update({
      where: { id: row.id },
      data: { storageKey: `${row.id}.hdx` },
    });

    expect(await service.maintain()).toEqual([]);
    const queued = await prisma.storageWriteIntent.findUniqueOrThrow({
      where: {
        namespace_key: { namespace: "privacy.export.delete", key: row.id },
      },
    });
    expect(queued.status).toBe("PENDING_PROMOTION");
    expect(existsSync(file)).toBe(true);
    const stillReady = await prisma.privacyExport.findUniqueOrThrow({
      where: { id: row.id },
    });
    expect(stillReady).toMatchObject({
      status: "READY",
      storageKey: `${row.id}.hdx`,
    });

    // A second tick does not enqueue a second deletion.
    await service.maintain();
    expect(
      await prisma.storageWriteIntent.count({
        where: { namespace: "privacy.export.delete", key: row.id },
      }),
    ).toBe(1);

    while (await reconciler.reconcileOne()) {
      // one row per pass
    }
    expect(existsSync(file)).toBe(false);
    expect(
      await prisma.privacyExport.findUniqueOrThrow({ where: { id: row.id } }),
    ).toMatchObject({
      status: "EXPIRED",
      storageKey: null,
    });
    expect(
      await prisma.storageWriteIntent.findUniqueOrThrow({
        where: {
          namespace_key: { namespace: "privacy.export.delete", key: row.id },
        },
      }),
    ).toMatchObject({ status: "READY", attempts: 1, lastError: null });
  });

  it("keeps the export READY while the unlink fails, and converges after the file is gone", async () => {
    const row = await exportRow("READY", new Date(Date.now() - day), null);
    const file = path.join(exportRoot, `${row.id}.hdx`);
    // A directory in place of the file: unlink fails deterministically (EISDIR/EPERM).
    mkdirSync(file);
    writeFileSync(path.join(file, "keep"), "x");
    await prisma.privacyExport.update({
      where: { id: row.id },
      data: { storageKey: `${row.id}.hdx` },
    });

    await service.maintain();
    expect(await reconciler.reconcileOne()).toBe(true);
    const failed = await prisma.storageWriteIntent.findUniqueOrThrow({
      where: {
        namespace_key: { namespace: "privacy.export.delete", key: row.id },
      },
    });
    expect(failed.status).toBe("PENDING_PROMOTION");
    expect(failed.attempts).toBe(1);
    expect(failed.lastError).toEqual(expect.stringContaining("E"));
    // No false "expired".
    expect(
      await prisma.privacyExport.findUniqueOrThrow({ where: { id: row.id } }),
    ).toMatchObject({ status: "READY" });

    // The operator clears the obstacle; the next attempt converges.
    rmSync(file, { recursive: true, force: true });
    await prisma.storageWriteIntent.update({
      where: { id: failed.id },
      data: { nextAttemptAt: new Date(Date.now() - 1000) },
    });
    expect(await reconciler.reconcileOne()).toBe(true);
    expect(
      await prisma.privacyExport.findUniqueOrThrow({ where: { id: row.id } }),
    ).toMatchObject({
      status: "EXPIRED",
      storageKey: null,
    });
  });

  it("lets exactly one of two reconcilers claim a row", async () => {
    const row = await exportRow(
      "READY",
      new Date(Date.now() - day),
      `${randomUUID()}.hdx`,
    );
    // Not created on disk: ENOENT counts as success, so the assertion is about the lease.
    await service.maintain();
    const results = await Promise.all([
      reconciler.reconcileOne(),
      reconciler.reconcileOne(),
    ]);
    expect(results.filter(Boolean)).toHaveLength(1);
    const intent = await prisma.storageWriteIntent.findUniqueOrThrow({
      where: {
        namespace_key: { namespace: "privacy.export.delete", key: row.id },
      },
    });
    expect(intent.attempts).toBe(1);
    expect(intent.status).toBe("READY");
  });

  it("quarantines a row it cannot finish instead of dropping it", async () => {
    const row = await exportRow("READY", new Date(Date.now() - day), null);
    const file = path.join(exportRoot, `${row.id}.hdx`);
    mkdirSync(file);
    writeFileSync(path.join(file, "keep"), "x");
    await prisma.privacyExport.update({
      where: { id: row.id },
      data: { storageKey: `${row.id}.hdx` },
    });
    await service.maintain();
    // Pretend the attempts are spent: the next failure must be terminal, not silent.
    await prisma.storageWriteIntent.updateMany({
      where: { namespace: "privacy.export.delete", key: row.id },
      data: { maxAttempts: 1 },
    });
    await reconciler.reconcileOne();
    expect(
      await prisma.storageWriteIntent.findUniqueOrThrow({
        where: {
          namespace_key: { namespace: "privacy.export.delete", key: row.id },
        },
      }),
    ).toMatchObject({
      status: "FAILED",
      lastError: expect.stringContaining("E"),
    });
    // Still not downloadable, still not called EXPIRED.
    expect(
      await prisma.privacyExport.findUniqueOrThrow({ where: { id: row.id } }),
    ).toMatchObject({ status: "READY" });
    rmSync(file, { recursive: true, force: true });
  });
});
