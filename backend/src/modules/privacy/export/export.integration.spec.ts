/**
 * Paket 2.6 (§14): data-subject export against a real PostgreSQL. Runs only
 * when PRIVACY_IT_DATABASE_URL points at a migrated, disposable database.
 */
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import JSZip from "jszip";
import { PrismaPg } from "@prisma/adapter-pg";
import { PrismaClient } from "../../../generated/prisma/client";
import { DiskTicketAttachmentStorage } from "../../tickets/attachments/disk-ticket-attachment-storage";
import { PrivacyExportService } from "./export.service";
import { PrivacyDeletionReconciler } from "../deletion/privacy-deletion-reconciler.service";

const url = process.env.PRIVACY_IT_DATABASE_URL;
const describeIfDatabase = url ? describe : describe.skip;

async function collect(stream: NodeJS.ReadableStream): Promise<Buffer> {
  const parts: Buffer[] = [];
  for await (const part of stream) parts.push(part as Buffer);
  return Buffer.concat(parts);
}

describeIfDatabase("privacy export (integration)", () => {
  jest.setTimeout(120_000);
  let prisma: PrismaClient;
  let service: PrivacyExportService;
  let exportRoot: string;
  let uploadRoot: string;
  const stamp = Date.now();
  const ids: Record<string, string> = {};
  const actor = (id: string) =>
    ({
      principal: { subjectId: id },
      requestId: null,
      sessionId: null,
    }) as never;

  beforeAll(async () => {
    process.env.PRIVACY_EXPORT_KEY = "integration-export-key-0123456789";
    prisma = new PrismaClient({
      adapter: new PrismaPg({ connectionString: url! }),
    });
    uploadRoot = mkdtempSync(path.join(tmpdir(), "export-it-"));
    exportRoot = path.join(uploadRoot, "privacy-exports");
    const loader = {
      load: async () => ({
        exportIncludeAttachmentsDefault: true,
        exportMaxAttachmentBytes: 1024 * 1024,
        exportLinkValidDays: 7,
        // W3.51 (`BA-privacy-08`): generous here, so the regular package stays
        // complete; the truncation case below brings its own limits.
        exportMaxRows: 100_000,
        exportMaxContentBytes: 64 * 1024 * 1024,
        exportMaxBuildMs: 60_000,
      }),
    };
    service = new PrivacyExportService(
      prisma as never,
      loader as never,
      new DiskTicketAttachmentStorage(uploadRoot),
      exportRoot,
    );

    const unit = await prisma.organizationalUnit.create({
      data: {
        name: "U",
        type: "DIRECTORATE",
        distinguishedName: `OU=E${stamp}`,
        ouPath: `/e${stamp}`,
      },
    });
    const category = await prisma.serviceCategory.create({
      data: { name: "C", slug: `ec${stamp}` },
    });
    const svc = await prisma.service.create({
      data: { name: "Štampači", slug: `es${stamp}`, categoryId: category.id },
    });
    const form = await prisma.formVersion.create({
      data: { serviceId: svc.id, version: 1, schema: {} },
    });
    const dpo = await prisma.user.create({
      data: { email: `dpo${stamp}@x.ba`, displayName: "DPO Službenik" },
    });
    const other = await prisma.user.create({
      data: { email: `o${stamp}@x.ba`, displayName: "Drugi Admin" },
    });
    const agent = await prisma.user.create({
      data: { email: `ag${stamp}@x.ba`, displayName: "Edin Agent" },
    });
    const subject = await prisma.user.create({
      data: { email: `s${stamp}@x.ba`, displayName: "Selma Subjekt" },
    });
    Object.assign(ids, { dpo: dpo.id, other: other.id, subject: subject.id });
    const ticket = await prisma.ticket.create({
      data: {
        ticketNumber: `E-${stamp}`,
        title: '=HYPERLINK("x") ne radi štampač',
        description: "Opis",
        formData: { floor: 3 },
        priority: "LOW",
        impact: "LOW",
        urgency: "LOW",
        originUnitId: unit.id,
        serviceId: svc.id,
        formVersionId: form.id,
        requesterId: subject.id,
      },
    });
    const message = await prisma.ticketMessage.create({
      data: {
        ticketId: ticket.id,
        type: "USER_REPLY",
        body: "Moja poruka",
        authorUserId: subject.id,
      },
    });
    await prisma.ticketMessage.create({
      data: {
        ticketId: ticket.id,
        type: "AGENT_REPLY",
        body: "Javni odgovor",
        authorUserId: agent.id,
      },
    });
    await prisma.ticketMessage.create({
      data: {
        ticketId: ticket.id,
        type: "INTERNAL_NOTE",
        body: "Tajna interna bilješka",
        authorUserId: agent.id,
      },
    });
    const storagePath = `tickets/${ticket.id}/a.txt`;
    mkdirSync(path.join(uploadRoot, "tickets", ticket.id), { recursive: true });
    writeFileSync(path.join(uploadRoot, storagePath), "sadržaj priloga");
    await prisma.ticketAttachment.create({
      data: {
        ticketId: ticket.id,
        messageId: message.id,
        storagePath,
        originalName: "račun/../x.txt",
        mimeType: "text/plain",
        extension: "txt",
        sizeBytes: 16,
        classification: "INTERNAL",
        uploadedByUserId: subject.id,
      },
    });
    await prisma.userSession.create({
      data: {
        userId: subject.id,
        provider: "local",
        expiresAt: new Date(Date.now() + 3_600_000),
        ipAddress: "10.1.2.3",
      },
    });
  });

  afterAll(async () => {
    await prisma?.$disconnect();
  });

  it("refuses internal notes without a reason and a second parallel export", async () => {
    await expect(
      service.create(
        { subjectUserId: ids.subject, includeInternalNotes: true },
        actor(ids.dpo),
      ),
    ).rejects.toMatchObject({
      code: "INVALID_INPUT",
    });
    const { view } = await service.create(
      { subjectUserId: ids.subject },
      actor(ids.dpo),
    );
    ids.export = view.id;
    expect(view.status).toBe("QUEUED");
    await expect(
      service.create({ subjectUserId: ids.subject }, actor(ids.dpo)),
    ).rejects.toMatchObject({ code: "ALREADY_RUNNING" });
  });

  it("builds an encrypted package and only the requester downloads it", async () => {
    const summary = await service.execute(ids.export);
    expect(summary?.counts.tickets).toBe(1);
    const file = path.join(exportRoot, `${ids.export}.hdx`);
    expect(readFileSync(file).includes(Buffer.from("Moja poruka"))).toBe(false);
    expect(readFileSync(file).subarray(0, 4).toString()).toBe("HDX1");

    await expect(
      service.openDownload(ids.export, actor(ids.other)),
    ).rejects.toMatchObject({ code: "FORBIDDEN" });
    const { stream, filename, whenSettled } = await service.openDownload(
      ids.export,
      actor(ids.dpo),
    );
    expect(filename).toMatch(/\.zip$/);
    // W3.49 (`BA-privacy-06`): opening is an attempt - nothing is delivered yet, and
    // no `downloaded` event exists until the stream ends.
    const beforeDelivery = await prisma.privacyExport.findUniqueOrThrow({
      where: { id: ids.export },
    });
    expect(beforeDelivery).toMatchObject({
      downloadAttempts: 1,
      downloadCount: 0,
    });
    expect(
      await prisma.auditLog.count({
        where: {
          action: "privacy.export.download_attempted",
          entityId: ids.export,
        },
      }),
    ).toBe(1);
    expect(
      await prisma.auditLog.count({
        where: { action: "privacy.export.downloaded", entityId: ids.export },
      }),
    ).toBe(0);
    const zip = await JSZip.loadAsync(await collect(stream));
    await whenSettled();
    const names = Object.keys(zip.files);
    expect(names).toEqual(
      expect.arrayContaining([
        "README.txt",
        "profile.json",
        "tickets.json",
        "tickets.csv",
        "messages.json",
        "authored.json",
        "problems.json",
        "changes.json",
        "activity.json",
        "sessions.json",
        "notifications.json",
        "audit.json",
      ]),
    );
    const messages = JSON.parse(
      await zip.file("messages.json")!.async("string"),
    ) as { author: string; body: string }[];
    expect(messages.map((m) => [m.author, m.body])).toEqual(
      expect.arrayContaining([
        ["Selma Subjekt", "Moja poruka"],
        ["Agent", "Javni odgovor"],
      ]),
    );
    expect(JSON.stringify(messages)).not.toContain("Tajna interna");
    expect(JSON.stringify(messages)).not.toContain("Edin Agent");
    const csv = await zip.file("tickets.csv")!.async("string");
    expect(csv.charCodeAt(0)).toBe(0xfeff);
    expect(csv).toContain(`"'=HYPERLINK(""x"") ne radi štampač"`);
    const attachment = names.find(
      (name) => name.startsWith("attachments/") && name.endsWith(".txt"),
    )!;
    expect(attachment).not.toContain("/../");
    expect(await zip.file(attachment)!.async("string")).toBe("sadržaj priloga");
    const sessions = JSON.parse(
      await zip.file("sessions.json")!.async("string"),
    ) as { ipAddress: string }[];
    expect(sessions[0].ipAddress).toBe("10.1.2.3");

    const row = await prisma.privacyExport.findUniqueOrThrow({
      where: { id: ids.export },
    });
    expect(row).toMatchObject({ downloadCount: 1, downloadAttempts: 1 });
    expect(row.lastDeliveredAt).not.toBeNull();
    const delivered = await prisma.auditLog.findFirstOrThrow({
      where: { action: "privacy.export.downloaded", entityId: ids.export },
    });
    expect(delivered.metadata).toMatchObject({
      download: 1,
      subjectUserId: ids.subject,
    });
  });

  // W3.51 (`BA-privacy-08`): the budget is real in the database, not only in the
  // builder - an export that hit it is delivered as READY and flagged truncated,
  // and the archive itself explains the cut.
  it("flags a budget-cut export as truncated and carries the manifest", async () => {
    const narrowLoader = {
      load: async () => ({
        exportIncludeAttachmentsDefault: false,
        exportMaxAttachmentBytes: 1024,
        exportLinkValidDays: 7,
        exportMaxRows: 2,
        exportMaxContentBytes: 1024 * 1024,
        exportMaxBuildMs: 60_000,
      }),
    };
    const narrow = new PrivacyExportService(
      prisma as never,
      narrowLoader as never,
      new DiskTicketAttachmentStorage(uploadRoot),
      exportRoot,
    );
    const { view } = await service.create(
      { subjectUserId: ids.subject, includeAttachments: false },
      actor(ids.dpo),
    );
    const summary = await narrow.execute(view.id);

    expect(summary?.truncated).toBe(true);
    expect(summary!.rows).toBeLessThanOrEqual(2);
    const row = await prisma.privacyExport.findUniqueOrThrow({
      where: { id: view.id },
    });
    expect(row).toMatchObject({ status: "READY", truncated: true });
    expect((await service.get(view.id, ids.dpo)).truncated).toBe(true);

    const { stream } = await service.openDownload(view.id, actor(ids.dpo));
    const zip = await JSZip.loadAsync(await collect(stream));
    const manifest = JSON.parse(
      await zip.file("manifest.json")!.async("string"),
    ) as {
      truncated: boolean;
      truncatedCategories: { category: string }[];
      notBuiltCategories: { category: string }[];
    };
    expect(manifest.truncated).toBe(true);
    expect(
      [...manifest.truncatedCategories, ...manifest.notBuiltCategories].length,
    ).toBeGreaterThan(0);
    expect(await zip.file("README.txt")!.async("string")).toContain("SKRAĆEN");
  });

  // W3.49 (`BA-privacy-06`): a fresh READY export per failure mode, so the counter
  // of one case cannot hide behind another.
  const freshExport = async (): Promise<string> => {
    const { view } = await service.create(
      { subjectUserId: ids.subject, includeAttachments: false },
      actor(ids.dpo),
    );
    await service.execute(view.id);
    return view.id;
  };

  it("records a corrupt ciphertext as a failed delivery, not as a download", async () => {
    const id = await freshExport();
    const file = path.join(exportRoot, `${id}.hdx`);
    // Drop the trailing tag: the stream authenticates frame by frame, so this is a
    // real "delivered half a file" scenario, not a synthetic flag.
    const encrypted = readFileSync(file);
    writeFileSync(file, encrypted.subarray(0, encrypted.length - 20));

    const { stream, whenSettled } = await service.openDownload(
      id,
      actor(ids.dpo),
    );
    await expect(collect(stream)).rejects.toThrow();
    await whenSettled();

    const row = await prisma.privacyExport.findUniqueOrThrow({ where: { id } });
    expect(row).toMatchObject({
      downloadAttempts: 1,
      downloadCount: 0,
      lastDeliveredAt: null,
    });
    expect(
      await prisma.auditLog.count({
        where: { action: "privacy.export.downloaded", entityId: id },
      }),
    ).toBe(0);
    const failed = await prisma.auditLog.findFirstOrThrow({
      where: { action: "privacy.export.download_failed", entityId: id },
    });
    expect(failed.metadata).toMatchObject({
      reason: "decrypt_failed",
      download: 1,
      subjectUserId: ids.subject,
    });
  });

  it("records a client that disconnects before reading as an aborted delivery", async () => {
    const id = await freshExport();
    const { stream, whenSettled } = await service.openDownload(
      id,
      actor(ids.dpo),
    );
    stream.destroy();
    await whenSettled();

    const row = await prisma.privacyExport.findUniqueOrThrow({ where: { id } });
    expect(row).toMatchObject({ downloadAttempts: 1, downloadCount: 0 });
    const failed = await prisma.auditLog.findFirstOrThrow({
      where: { action: "privacy.export.download_failed", entityId: id },
    });
    expect(failed.metadata).toMatchObject({
      reason: "client_aborted",
      download: 1,
    });
  });

  it("records a missing file as a failed attempt and still refuses the download", async () => {
    const id = await freshExport();
    rmSync(path.join(exportRoot, `${id}.hdx`));
    await expect(
      service.openDownload(id, actor(ids.dpo)),
    ).rejects.toMatchObject({ code: "EXPORT_EXPIRED" });

    const row = await prisma.privacyExport.findUniqueOrThrow({ where: { id } });
    expect(row).toMatchObject({ downloadAttempts: 1, downloadCount: 0 });
    const failed = await prisma.auditLog.findFirstOrThrow({
      where: { action: "privacy.export.download_failed", entityId: id },
    });
    expect(failed.metadata).toMatchObject({ reason: "file_missing", bytes: 0 });
  });

  it("includes internal notes only when requested with a reason", async () => {
    const { view } = await service.create(
      {
        subjectUserId: ids.subject,
        includeInternalNotes: true,
        includeAttachments: false,
        internalNotesReason: "Zahtjev suda br. 123",
      },
      actor(ids.dpo),
    );
    await service.execute(view.id);
    const { stream } = await service.openDownload(view.id, actor(ids.dpo));
    const zip = await JSZip.loadAsync(await collect(stream));
    expect(await zip.file("messages.json")!.async("string")).toContain(
      "Tajna interna",
    );
    expect(
      Object.keys(zip.files).some((name) => name.startsWith("attachments/")),
    ).toBe(false);
  });

  // W3.48 (`BA-privacy-05`): expiring is scheduled, not asserted. The link is dead
  // immediately (expiresAt), the file and the EXPIRED status follow the manifest -
  // so the old assertion "maintain() deleted it" is now the proof that it did not.
  it("expires the link, keeps the row READY until the file is gone, then marks it EXPIRED", async () => {
    const file = path.join(exportRoot, `${ids.export}.hdx`);
    await prisma.privacyExport.update({
      where: { id: ids.export },
      data: { expiresAt: new Date(Date.now() - 1000) },
    });
    await expect(
      service.openDownload(ids.export, actor(ids.dpo)),
    ).rejects.toMatchObject({ code: "EXPORT_EXPIRED" });
    await service.maintain();
    expect(existsSync(file)).toBe(true);
    const queued = await prisma.storageWriteIntent.findUniqueOrThrow({
      where: {
        namespace_key: { namespace: "privacy.export.delete", key: ids.export },
      },
    });
    expect(queued.status).toBe("PENDING_PROMOTION");
    expect(
      (
        await prisma.privacyExport.findUniqueOrThrow({
          where: { id: ids.export },
        })
      ).status,
    ).toBe("READY");

    const reconciler = new PrivacyDeletionReconciler(
      prisma as never,
      exportRoot,
      { remove: async () => undefined } as never,
    );
    while (await reconciler.reconcileOne()) {
      // one row per pass; stops as soon as the manifest is empty
    }
    expect(existsSync(file)).toBe(false);
    expect(
      (
        await prisma.privacyExport.findUniqueOrThrow({
          where: { id: ids.export },
        })
      ).status,
    ).toBe("EXPIRED");
    expect(
      await prisma.storageWriteIntent.findUniqueOrThrow({
        where: {
          namespace_key: {
            namespace: "privacy.export.delete",
            key: ids.export,
          },
        },
      }),
    ).toMatchObject({ status: "READY", lastError: null });
  });

  // §5.2: opt-in (PRIVACY_IT_PERF=1) — 5000 tickets, 4 messages each, under 60 s.
  (process.env.PRIVACY_IT_PERF === "1" ? it : it.skip)(
    "exports 5000 tickets within the budget",
    async () => {
      const template = await prisma.ticket.findFirstOrThrow({
        where: { requesterId: ids.subject },
      });
      const rows = Array.from({ length: 5000 }, (_, index) => ({
        ticketNumber: `P-${stamp}-${index}`,
        title: `Perf ${index}`,
        description: "x".repeat(400),
        priority: template.priority,
        impact: template.impact,
        urgency: template.urgency,
        originUnitId: template.originUnitId,
        serviceId: template.serviceId,
        formVersionId: template.formVersionId,
        requesterId: ids.subject,
      }));
      await prisma.ticket.createMany({ data: rows });
      const created = await prisma.ticket.findMany({
        where: { ticketNumber: { startsWith: `P-${stamp}-` } },
        select: { id: true },
      });
      await prisma.ticketMessage.createMany({
        data: created.flatMap((t) =>
          Array.from({ length: 4 }, (_, n) => ({
            ticketId: t.id,
            type: "USER_REPLY" as const,
            body: `poruka ${n} `.repeat(20),
            authorUserId: ids.subject,
          })),
        ),
      });
      const { view } = await service.create(
        { subjectUserId: ids.subject, includeAttachments: false },
        actor(ids.dpo),
      );
      const started = Date.now();
      const summary = await service.execute(view.id);
      const elapsed = Date.now() - started;
      console.log(
        `export perf: ${summary?.counts.tickets} tickets, ${summary?.counts.messages} messages in ${elapsed} ms`,
      );
      expect(summary?.counts.tickets).toBe(5001);
      expect(elapsed).toBeLessThan(60_000);
    },
  );
});
