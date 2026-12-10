jest.mock("../../problems/problem-principal-scope", () => ({
  problemPrincipalScope: jest.fn(async () => ({})),
}));

import { ExportBuilder, type ExportBuildOptions } from "./export-builder";
import type { ExportBudgetLimits } from "./export-budget";

/**
 * W3.51 (`BA-privacy-08`): what a *big* subject does to the worker.
 *
 * The integration spec proves the archive is correct; this one proves it is
 * bounded. A fake Prisma serves an arbitrarily long history page by page — the
 * same way the real one does with `skip`/`take` — and the test measures what the
 * builder actually read and what it admitted, so "we paginate" is a number, not
 * a claim.
 */

const subject = {
  id: "u1",
  email: "a@b.ba",
  displayName: "Subject",
  isActive: true,
  isLocalOnly: true,
  preferredLocale: "bs",
  keyboardShortcuts: {},
  company: null,
  department: null,
  distinguishedName: null,
  createdAt: new Date("2027-01-01T00:00:00.000Z"),
  anonymizedAt: null,
  organizationalUnit: null,
  manager: null,
  userRoles: [],
  groupMembers: [],
  mfa: null,
};

type Page = { skip?: number; take?: number; where?: { id?: { gt?: string } } };

/** The builder pages by keyset (`id > cursor`), exactly like Prisma does. */
function startFrom(cursor: string | undefined): number {
  if (cursor === undefined || cursor === "") return 0;
  const match = /^(\d+)$/.exec(cursor.replace(/^[a-z]+/, ""));
  return match === null ? 0 : Number(match[1]) + 1;
}

function pages<T>(total: number, make: (index: number) => T) {
  const calls: Page[] = [];
  const findMany = jest.fn(async (args: Page = {}) => {
    calls.push(args);
    const start = startFrom(args.where?.id?.gt);
    const take = args.take ?? 1000;
    const size = Math.max(0, Math.min(take, total - start));
    return Array.from({ length: size }, (_unused, index) =>
      make(start + index),
    );
  });
  return { findMany, calls };
}

const ticket = (index: number) => ({
  id: `t${index}`,
  ticketNumber: `T-${index}`,
  title: `Tiket ${index}`,
  description: "Opis",
  formData: {},
  status: "CLOSED",
  priority: "LOW",
  createdAt: new Date("2027-01-02T00:00:00.000Z"),
  resolvedAt: null,
  closedAt: null,
  resolutionNote: null,
  service: { name: "Servis" },
  csat: null,
});

const message = (index: number, body = "Poruka") => ({
  id: `m${index}`,
  ticketId: "t0",
  type: "USER_REPLY",
  body,
  authorUserId: "u1",
  createdAt: new Date("2027-01-03T00:00:00.000Z"),
  ticket: { ticketNumber: "T-0" },
});

const auditRow = (index: number) => ({
  id: `a${index}`,
  action: "ticket.updated",
  entityType: "Ticket",
  entityId: "u1",
  actorUserId: "u1",
  metadata: { field: "status" },
  createdAt: new Date("2027-01-04T00:00:00.000Z"),
});

function fakePrisma(
  options: {
    readonly tickets?: number;
    readonly messages?: number;
    readonly messageBody?: string;
    readonly audit?: number;
  } = {},
) {
  const ticketPages = pages(options.tickets ?? 2, ticket);
  const messagePages = pages(options.messages ?? 2, (index) =>
    message(index, options.messageBody),
  );
  const auditPages = pages(options.audit ?? 3, auditRow);
  const empty = () => ({ findMany: jest.fn(async () => []) });
  const prisma = {
    user: { findUniqueOrThrow: jest.fn(async () => subject) },
    userNotificationPreference: empty(),
    ticket: ticketPages,
    ticketMessage: messagePages,
    ticketActivity: empty(),
    ticketTimeLog: empty(),
    ticketMessageMention: empty(),
    userSession: empty(),
    notification: empty(),
    onCallRotationMember: empty(),
    onCallOverride: empty(),
    onCallSwapRequest: empty(),
    announcementAcknowledgement: empty(),
    announcementDismissal: empty(),
    problem: empty(),
    problemEvent: empty(),
    changeRequest: empty(),
    changeApproval: empty(),
    changeEvent: empty(),
    auditLog: auditPages,
    ticketAttachment: empty(),
    appSetting: { findUnique: jest.fn(async () => null) },
  };
  return { prisma, ticketPages, messagePages, auditPages };
}

const storage = { read: jest.fn(async () => Buffer.from("prilog")) } as never;

function options(
  limits: ExportBudgetLimits,
  overrides: Partial<ExportBuildOptions> = {},
): ExportBuildOptions {
  return {
    subjectUserId: "u1",
    requestedByUserId: null,
    includeAttachments: false,
    includeInternalNotes: false,
    maxAttachmentBytes: 1024,
    exportedByName: "DPO",
    now: new Date("2027-02-01T00:00:00.000Z"),
    limits,
    ...overrides,
  };
}

const generous: ExportBudgetLimits = {
  maxRows: 100_000,
  maxBytes: 64 * 1024 * 1024,
  maxDurationMs: 60_000,
};

async function readJson(
  zip: Awaited<ReturnType<ExportBuilder["build"]>>["zip"],
  name: string,
) {
  return JSON.parse(await zip.file(name)!.async("string")) as unknown;
}

describe("ExportBuilder budget (W3.51, BA-privacy-08)", () => {
  it("builds a complete archive with a manifest when the budget is not reached", async () => {
    const { prisma } = fakePrisma({ tickets: 3, messages: 4, audit: 5 });
    const { zip, summary } = await new ExportBuilder(
      prisma as never,
      storage,
    ).build(options(generous));

    expect(summary.truncated).toBe(false);
    expect(summary.truncations).toEqual([]);
    expect(summary.notBuilt).toEqual([]);
    expect(summary.counts).toMatchObject({
      profile: 1,
      tickets: 3,
      messages: 4,
      audit: 5,
    });
    expect(summary.rows).toBe(1 + 3 + 4 + 4 + 5); // profile + tickets + messages + authored + audit

    const manifest = (await readJson(zip, "manifest.json")) as Record<
      string,
      unknown
    >;
    expect(manifest).toMatchObject({
      format: "helpdesk-privacy-export/2",
      truncated: false,
      subjectUserId: "u1",
    });
    expect(manifest.limits).toEqual(generous);
    const readme = await zip.file("README.txt")!.async("string");
    expect(readme).toContain("manifest.json");
    expect(readme).not.toContain("SKRAĆEN");
  });

  it("stops at the row budget, keeps the archive parseable and says what was cut", async () => {
    // 200 000 audit rows against a 60-row budget: everything before audit is tiny.
    const { prisma, auditPages } = fakePrisma({
      tickets: 2,
      messages: 2,
      audit: 200_000,
    });
    const { zip, summary } = await new ExportBuilder(
      prisma as never,
      storage,
    ).build(
      options({
        maxRows: 60,
        maxBytes: 64 * 1024 * 1024,
        maxDurationMs: 60_000,
      }),
    );

    expect(summary.rows).toBeLessThanOrEqual(60);
    expect(summary.truncated).toBe(true);
    expect(summary.truncations).toEqual([
      expect.objectContaining({ category: "audit", reason: "row_budget" }),
    ]);
    const auditTruncation = summary.truncations[0]!;
    expect(auditTruncation.included).toBeLessThanOrEqual(60);
    expect(summary.counts.audit).toBe(auditTruncation.included);

    // The builder never read the whole history: one page was enough to know.
    const readRows = auditPages.calls.reduce(
      (sum, call) => sum + (call.take ?? 1000),
      0,
    );
    expect(auditPages.calls).toHaveLength(1);
    expect(readRows).toBeLessThanOrEqual(1000);

    // Everything written is still valid JSON, and the manifest carries the cut.
    expect(Array.isArray(await readJson(zip, "audit.json"))).toBe(true);
    expect(Array.isArray(await readJson(zip, "tickets.json"))).toBe(true);
    const manifest = (await readJson(zip, "manifest.json")) as {
      truncated: boolean;
      truncatedCategories: unknown[];
      totals: { rows: number };
    };
    expect(manifest.truncated).toBe(true);
    expect(manifest.truncatedCategories).toEqual([auditTruncation]);
    expect(manifest.totals.rows).toBeLessThanOrEqual(60);

    const readme = await zip.file("README.txt")!.async("string");
    expect(readme).toContain("SKRAĆEN");
    expect(readme).toContain("TRUNCATED");
    expect(readme).toContain("audit");
  });

  it("stops on the byte budget when the rows are few but large", async () => {
    const body = "x".repeat(4096);
    const { prisma } = fakePrisma({
      tickets: 1,
      messages: 200,
      messageBody: body,
      audit: 1,
    });
    const { zip, summary } = await new ExportBuilder(
      prisma as never,
      storage,
    ).build(
      options({ maxRows: 100_000, maxBytes: 20 * 1024, maxDurationMs: 60_000 }),
    );

    expect(summary.truncated).toBe(true);
    expect(summary.truncations.map((item) => item.reason)).toContain(
      "byte_budget",
    );
    expect(summary.contentBytes).toBeLessThanOrEqual(20 * 1024);
    const manifest = (await readJson(zip, "manifest.json")) as {
      totals: { contentBytes: number };
    };
    expect(manifest.totals.contentBytes).toBeLessThanOrEqual(20 * 1024);
  });

  it("stops on the time budget and does not query what comes after it", async () => {
    let seconds = 0;
    const { prisma, auditPages } = fakePrisma({
      tickets: 2,
      messages: 2,
      audit: 5000,
    });
    const { zip, summary } = await new ExportBuilder(
      prisma as never,
      storage,
    ).build(
      options(
        { maxRows: 100_000, maxBytes: 64 * 1024 * 1024, maxDurationMs: 20_000 },
        // Every clock read costs five seconds: the build runs out mid-way, not
        // because of the data volume but because it took too long.
        { clock: () => (seconds += 5000) },
      ),
    );

    expect(summary.truncated).toBe(true);
    const reasons = [...summary.truncations, ...summary.notBuilt].map(
      (item) => item.reason,
    );
    expect(reasons).toContain("time_budget");
    // Nothing after the cut was read from the database.
    expect(auditPages.calls.length).toBeLessThanOrEqual(1);
    const manifest = (await readJson(zip, "manifest.json")) as {
      notBuiltCategories: { category: string; reason: string }[];
    };
    expect(manifest.notBuiltCategories.length).toBeGreaterThan(0);
    expect(manifest.notBuiltCategories[0]).toMatchObject({
      reason: "time_budget",
    });
  });

  it("keeps the attachment cap and pages the attachment table too", async () => {
    const { prisma } = fakePrisma({ tickets: 1, messages: 1, audit: 1 });
    const attachments = Array.from({ length: 1500 }, (_unused, index) => ({
      id: `f${index}`,
      originalName: `f${index}.bin`,
      storagePath: `tickets/f${index}.bin`,
      sizeBytes: 6,
      ticket: { ticketNumber: "T-0" },
    }));
    const findMany = jest.fn(async (args: Page = {}) => {
      const start = startFrom(args.where?.id?.gt);
      const take = args.take ?? 1000;
      return attachments.slice(start, start + take);
    });
    const withAttachments = { ...prisma, ticketAttachment: { findMany } };

    const { summary } = await new ExportBuilder(
      withAttachments as never,
      storage,
    ).build(
      options(generous, { includeAttachments: true, maxAttachmentBytes: 60 }),
    );

    // 60 bytes at six bytes each: ten attachments, the rest declared as skipped.
    expect(summary.attachmentsIncluded).toBe(10);
    expect(summary.attachmentsSkipped).toBe(1490);
    // Two pages were needed for the table, not one query for all 1 500 rows.
    expect(findMany).toHaveBeenCalledTimes(2);
    expect(findMany).toHaveBeenCalledWith(
      expect.objectContaining({ take: 1000 }),
    );
  });
});
