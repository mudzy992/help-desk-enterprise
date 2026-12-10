import JSZip from "jszip";
import type { PrismaService } from "../../../common/prisma/prisma.service";
import { formatChangeNumber } from "../../changes/change-rules";
import { changeDefaults } from "../../settings/definitions/change-settings";
import { formatProblemNumber } from "../../problems/problem-rules";
import { problemPrincipalScope } from "../../problems/problem-principal-scope";
import { problemDefaults } from "../../settings/definitions/problem-settings";
import { settingKeys } from "../../settings/setting-keys";
import type { TicketAttachmentStorage } from "../../tickets/attachments/attachments.types";
import {
  ExportBudget,
  type ExportBudgetLimits,
  type ExportBudgetReason,
  type ExportCategoryTruncation,
  type ExportNotBuilt,
} from "./export-budget";

const batch = 1000;

/** Version of the archive layout; the manifest carries it for whoever parses the ZIP. */
export const exportManifestFormat = "helpdesk-privacy-export/2";

export type ExportBuildOptions = {
  readonly subjectUserId: string;
  readonly requestedByUserId: string | null;
  readonly includeAttachments: boolean;
  readonly includeInternalNotes: boolean;
  readonly maxAttachmentBytes: number;
  readonly exportedByName: string;
  readonly now: Date;
  /** W3.51 (`BA-privacy-08`): the total budget for this build. */
  readonly limits: ExportBudgetLimits;
  /** Injected in tests so the time budget is deterministic. */
  readonly clock?: () => number;
};

export type ExportSummary = {
  readonly counts: Readonly<Record<string, number>>;
  readonly attachmentsIncluded: number;
  readonly attachmentsSkipped: number;
  readonly attachmentBytes: number;
  /** W3.51: did any limit cut this archive short? */
  readonly truncated: boolean;
  readonly truncations: readonly ExportCategoryTruncation[];
  readonly notBuilt: readonly ExportNotBuilt[];
  readonly rows: number;
  readonly contentBytes: number;
  readonly elapsedMs: number;
};

const roleLabels: Readonly<Record<string, string>> = {
  USER_REPLY: "User",
  AGENT_REPLY: "Agent",
  SYSTEM_EVENT: "System",
  INTERNAL_NOTE: "Agent (internal note)",
};

/**
 * Paket 2.6 (§5.1): builds the data-subject export as a ZIP (JSON for
 * portability, CSV with BOM for tickets, README in bs/en). Queries run in
 * batches of 1000 over indexed columns (`requesterId`, `authorUserId`,
 * `actorUserId`, `userId`). Other people's internal notes are included only
 * when explicitly requested (with a reason, audited by the caller).
 *
 * W3.51 (`BA-privacy-08`): the build now runs under one budget — rows, bytes and
 * wall clock — and every category is paged through Prisma instead of being
 * loaded whole. When a limit is reached the archive stops growing, the category
 * that was cut is written to `manifest.json`, the README says the export is
 * incomplete, and the row is marked `truncated` so the operator sees it. An
 * export that cannot be complete is still delivered, but never silently.
 */
export class ExportBuilder {
  constructor(
    private readonly prisma: PrismaService,
    private readonly attachmentStorage: TicketAttachmentStorage,
  ) {}

  async build(
    options: ExportBuildOptions,
  ): Promise<{ readonly zip: JSZip; readonly summary: ExportSummary }> {
    const zip = new JSZip();
    const counts: Record<string, number> = {};
    const u = options.subjectUserId;
    const budget = new ExportBudget(options.limits, options.clock);

    /** Reads one category page by page and admits rows only while the budget allows. */
    const collect = async <T extends { id: string }>(
      category: string,
      load: (cursor: string | undefined) => Promise<T[]>,
      map: (row: T) => unknown,
    ): Promise<unknown[]> => {
      const admitted: unknown[] = [];
      let cursor: string | undefined;
      for (;;) {
        if (budget.exhausted) {
          if (admitted.length === 0) budget.skip(category);
          return admitted;
        }
        const rows = await load(cursor);
        if (rows.length === 0) return admitted;
        for (const row of rows) {
          const mapped = map(row);
          if (!budget.admit(category, byteLength(mapped))) return admitted;
          admitted.push(mapped);
        }
        if (rows.length < batch) return admitted;
        cursor = rows[rows.length - 1]!.id;
      }
    };

    const user = await this.prisma.user.findUniqueOrThrow({
      where: { id: u },
      select: {
        id: true,
        email: true,
        displayName: true,
        isActive: true,
        isLocalOnly: true,
        preferredLocale: true,
        keyboardShortcuts: true,
        company: true,
        department: true,
        distinguishedName: true,
        createdAt: true,
        anonymizedAt: true,
        organizationalUnit: { select: { name: true, ouPath: true } },
        manager: { select: { displayName: true } },
        userRoles: { select: { role: { select: { key: true } } } },
        groupMembers: { select: { group: { select: { name: true } } } },
        mfa: { select: { enabledAt: true } },
      },
    });
    const preferences = await this.prisma.userNotificationPreference.findMany({
      where: { userId: u },
      select: { category: true, inApp: true, email: true },
    });
    const profile = {
      id: user.id,
      email: user.email,
      displayName: user.displayName,
      active: user.isActive,
      accountSource: user.isLocalOnly ? "local" : "directory",
      preferredLocale: user.preferredLocale,
      keyboardShortcuts: user.keyboardShortcuts,
      company: user.company,
      department: user.department,
      distinguishedName: user.distinguishedName,
      organizationalUnit: user.organizationalUnit,
      manager: user.manager?.displayName ?? null,
      roles: user.userRoles.map((row) => row.role.key),
      groups: user.groupMembers.map((row) => row.group.name),
      mfaEnabled: user.mfa?.enabledAt != null,
      createdAt: user.createdAt,
      anonymizedAt: user.anonymizedAt,
      notificationPreferences: preferences,
    };
    // The profile is one row, but it is still subject to the budget: an export
    // that cannot hold the person's own profile must be visibly truncated, not
    // silently missing its first file.
    if (budget.admit("profile", byteLength(profile))) {
      zip.file("profile.json", json(profile));
      counts.profile = 1;
    }

    // Tickets where the person is the requester.
    const ticketNumbers = new Map<string, string>();
    const tickets = await collect(
      "tickets",
      (cursor) =>
        this.prisma.ticket.findMany({
          where: { requesterId: u, id: { gt: cursor ?? "" } },
          orderBy: { id: "asc" },
          take: batch,
          select: {
            id: true,
            ticketNumber: true,
            title: true,
            description: true,
            formData: true,
            status: true,
            priority: true,
            createdAt: true,
            resolvedAt: true,
            closedAt: true,
            resolutionNote: true,
            service: { select: { name: true } },
            csat: { select: { rating: true, comment: true, createdAt: true } },
          },
        }),
      (row) => {
        ticketNumbers.set(row.id, row.ticketNumber);
        return {
          ticketNumber: row.ticketNumber,
          service: row.service.name,
          title: row.title,
          description: row.description,
          form: row.formData,
          status: row.status,
          priority: row.priority,
          createdAt: row.createdAt,
          resolvedAt: row.resolvedAt,
          closedAt: row.closedAt,
          resolutionNote: row.resolutionNote,
          satisfaction: row.csat,
        };
      },
    );
    type TicketRow = {
      ticketNumber: unknown;
      service: unknown;
      title: unknown;
      status: unknown;
      priority: unknown;
      createdAt: unknown;
      resolvedAt: unknown;
      closedAt: unknown;
      satisfaction: unknown;
    };
    counts.tickets = tickets.length;
    zip.file("tickets.json", json(tickets));
    zip.file(
      "tickets.csv",
      csv(
        [
          "ticketNumber",
          "service",
          "title",
          "status",
          "priority",
          "createdAt",
          "resolvedAt",
          "closedAt",
          "satisfaction",
        ],
        (tickets as TicketRow[]).map((t) => [
          t.ticketNumber,
          t.service,
          t.title,
          t.status,
          t.priority,
          t.createdAt,
          t.resolvedAt,
          t.closedAt,
          (t.satisfaction as { rating: number } | null)?.rating ?? "",
        ]),
      ),
    );
    tickets.length = 0;

    // Messages on those tickets: public ones (+ others' internal notes when requested).
    const messageTypes = [
      "USER_REPLY",
      "AGENT_REPLY",
      "SYSTEM_EVENT",
      ...(options.includeInternalNotes ? ["INTERNAL_NOTE"] : []),
    ];
    const ticketIds = [...ticketNumbers.keys()];
    const messages: unknown[] = [];
    if (budget.exhausted) budget.skip("messages");
    for (let index = 0; index < ticketIds.length; index += batch) {
      const chunk = ticketIds.slice(index, index + batch);
      const collected = await collect(
        "messages",
        (cursor) =>
          this.prisma.ticketMessage.findMany({
            where: {
              ticketId: { in: chunk },
              type: { in: messageTypes as never },
              id: { gt: cursor ?? "" },
            },
            orderBy: { id: "asc" },
            take: batch,
            select: {
              id: true,
              ticketId: true,
              type: true,
              body: true,
              authorUserId: true,
              createdAt: true,
            },
          }),
        (row) => ({
          ticketNumber: ticketNumbers.get(row.ticketId),
          type: row.type,
          author:
            row.authorUserId === u
              ? user.displayName
              : (roleLabels[row.type] ?? "Agent"),
          body: row.body,
          createdAt: row.createdAt,
        }),
      );
      messages.push(...collected);
      if (budget.exhausted) break;
    }
    counts.messages = messages.length;
    zip.file("messages.json", json(messages));
    messages.length = 0;

    // Everything the person wrote (the agent is a data subject too).
    const authored = await collect(
      "authored",
      (cursor) =>
        this.prisma.ticketMessage.findMany({
          where: { authorUserId: u, id: { gt: cursor ?? "" } },
          orderBy: { id: "asc" },
          take: batch,
          select: {
            id: true,
            type: true,
            body: true,
            createdAt: true,
            ticket: { select: { ticketNumber: true } },
          },
        }),
      (row) => ({
        ticketNumber: row.ticket.ticketNumber,
        type: row.type,
        body: row.body,
        createdAt: row.createdAt,
      }),
    );
    counts.authored = authored.length;
    zip.file("authored.json", json(authored));
    authored.length = 0;

    // Actions, time logs and mentions.
    const actions = await collect(
      "actions",
      (cursor) =>
        this.prisma.ticketActivity.findMany({
          where: { actorUserId: u, id: { gt: cursor ?? "" } },
          orderBy: { id: "asc" },
          take: batch,
          select: {
            id: true,
            action: true,
            payload: true,
            createdAt: true,
            ticket: { select: { ticketNumber: true } },
          },
        }),
      (row) => ({
        ticketNumber: row.ticket.ticketNumber,
        action: row.action,
        details: row.payload,
        createdAt: row.createdAt,
      }),
    );
    const timeLogs = await collect(
      "timeLogs",
      (cursor) =>
        this.prisma.ticketTimeLog.findMany({
          where: { userId: u, id: { gt: cursor ?? "" } },
          orderBy: { id: "asc" },
          take: batch,
          select: {
            id: true,
            startedAt: true,
            endedAt: true,
            durationSeconds: true,
            source: true,
            note: true,
            deletedAt: true,
            ticket: { select: { ticketNumber: true } },
          },
        }),
      ({ id: _id, ticket, ...row }) => ({
        ticketNumber: ticket.ticketNumber,
        ...row,
      }),
    );
    const mentions = await collect(
      "mentions",
      (cursor) =>
        this.prisma.ticketMessageMention.findMany({
          where: { userId: u, id: { gt: cursor ?? "" } },
          orderBy: { id: "asc" },
          take: batch,
          select: {
            id: true,
            createdAt: true,
            ticket: { select: { ticketNumber: true } },
          },
        }),
      (row) => ({
        ticketNumber: row.ticket.ticketNumber,
        createdAt: row.createdAt,
      }),
    );
    counts.actions = actions.length;
    counts.timeLogs = timeLogs.length;
    counts.mentions = mentions.length;
    zip.file("activity.json", json({ actions, timeLogs, mentions }));
    actions.length = 0;
    timeLogs.length = 0;
    mentions.length = 0;

    const sessions = await collect(
      "sessions",
      (cursor) =>
        this.prisma.userSession.findMany({
          where: { userId: u, id: { gt: cursor ?? "" } },
          orderBy: { id: "asc" },
          take: batch,
          select: {
            id: true,
            provider: true,
            mfaMethod: true,
            ipAddress: true,
            userAgent: true,
            createdAt: true,
            lastSeenAt: true,
            expiresAt: true,
            revokedAt: true,
            revokedReason: true,
          },
        }),
      ({ id: _id, ...row }) => row,
    );
    counts.sessions = sessions.length;
    zip.file("sessions.json", json(sessions));
    sessions.length = 0;

    const notifications = await collect(
      "notifications",
      (cursor) =>
        this.prisma.notification.findMany({
          where: { userId: u, id: { gt: cursor ?? "" } },
          orderBy: { id: "asc" },
          take: batch,
          select: {
            id: true,
            type: true,
            title: true,
            body: true,
            isRead: true,
            readAt: true,
            createdAt: true,
          },
        }),
      ({ id: _id, ...row }) => row,
    );
    counts.notifications = notifications.length;
    zip.file("notifications.json", json(notifications));
    notifications.length = 0;

    // Paket 2.9 (K3): on-call rotations, overrides and swap requests of the person.
    const onCallRotations = await collect(
      "onCall",
      (cursor) =>
        this.prisma.onCallRotationMember.findMany({
          where: { userId: u, id: { gt: cursor ?? "" } },
          orderBy: { id: "asc" },
          take: batch,
          select: {
            id: true,
            position: true,
            schedule: { select: { group: { select: { name: true } } } },
          },
        }),
      ({ id: _id, schedule, ...row }) => ({
        group: schedule.group.name,
        ...row,
      }),
    );
    const onCallOverrides = await collect(
      "onCall",
      (cursor) =>
        this.prisma.onCallOverride.findMany({
          where: { userId: u, id: { gt: cursor ?? "" } },
          orderBy: { id: "asc" },
          take: batch,
          select: {
            id: true,
            startsAt: true,
            endsAt: true,
            reason: true,
            createdAt: true,
            schedule: { select: { group: { select: { name: true } } } },
          },
        }),
      ({ schedule, ...row }) => ({ group: schedule.group.name, ...row }),
    );
    const onCallSwaps = await collect(
      "onCall",
      (cursor) =>
        this.prisma.onCallSwapRequest.findMany({
          where: {
            OR: [{ requesterId: u }, { colleagueId: u }],
            id: { gt: cursor ?? "" },
          },
          orderBy: { id: "asc" },
          take: batch,
          select: {
            id: true,
            requesterId: true,
            startsAt: true,
            endsAt: true,
            reason: true,
            status: true,
            decidedAt: true,
            createdAt: true,
            schedule: { select: { group: { select: { name: true } } } },
          },
        }),
      ({ id: _id, schedule, requesterId, ...row }) => ({
        group: schedule.group.name,
        role: requesterId === u ? "requester" : "colleague",
        ...row,
      }),
    );
    counts.onCall =
      onCallRotations.length + onCallOverrides.length + onCallSwaps.length;
    zip.file(
      "on-call.json",
      json({
        rotations: onCallRotations,
        overrides: onCallOverrides,
        swapRequests: onCallSwaps,
      }),
    );
    onCallRotations.length = 0;
    onCallOverrides.length = 0;
    onCallSwaps.length = 0;

    // Paket 2.9 (K2): announcements the person acknowledged or closed.
    const announcementAcks = await collect(
      "announcements",
      (cursor) =>
        this.prisma.announcementAcknowledgement.findMany({
          where: { userId: u, id: { gt: cursor ?? "" } },
          orderBy: { id: "asc" },
          take: batch,
          select: {
            id: true,
            acknowledgedAt: true,
            announcement: {
              select: { title: true, startsAt: true, endsAt: true },
            },
          },
        }),
      ({ id: _id, announcement, ...row }) => ({ ...announcement, ...row }),
    );
    const announcementDismissals = await collect(
      "announcements",
      (cursor) =>
        this.prisma.announcementDismissal.findMany({
          where: { userId: u, id: { gt: cursor ?? "" } },
          orderBy: { id: "asc" },
          take: batch,
          select: {
            id: true,
            dismissedAt: true,
            announcement: {
              select: { title: true, startsAt: true, endsAt: true },
            },
          },
        }),
      ({ announcement, ...row }) => ({ ...announcement, ...row }),
    );
    counts.announcements =
      announcementAcks.length + announcementDismissals.length;
    zip.file(
      "announcements.json",
      json({
        acknowledgements: announcementAcks,
        dismissals: announcementDismissals,
      }),
    );
    announcementAcks.length = 0;
    announcementDismissals.length = 0;

    // Paket 3.3 P6: problems the person reported or owns, and their own problem actions.
    // The archive may be downloaded by the privacy administrator and handed to the subject.
    // Both must be in problem.read scope; absent requester fails closed.
    const [subjectScope, requesterScope] = await Promise.all([
      problemPrincipalScope(this.prisma, u),
      options.requestedByUserId === null
        ? Promise.resolve({ id: { in: [] as string[] } })
        : problemPrincipalScope(this.prisma, options.requestedByUserId),
    ]);
    const scopes = [subjectScope, requesterScope].filter(
      (scope) => scope !== null,
    );
    const problemPrefixRow = await this.prisma.appSetting.findUnique({
      where: { key: settingKeys.privateProblemsNumberPrefix },
      select: { value: true },
    });
    const problems = await collect(
      "problems",
      (cursor) =>
        this.prisma.problem.findMany({
          where: {
            OR: [{ createdByUserId: u }, { ownerUserId: u }],
            AND: scopes,
            id: { gt: cursor ?? "" },
          },
          orderBy: { id: "asc" },
          take: batch,
          select: {
            id: true,
            sequence: true,
            title: true,
            description: true,
            status: true,
            priority: true,
            rootCause: true,
            workaround: true,
            resolution: true,
            createdByUserId: true,
            ownerUserId: true,
            createdAt: true,
            resolvedAt: true,
            closedAt: true,
          },
        }),
      ({ id: _id, sequence, createdByUserId, ownerUserId, ...row }) => ({
        number: formatProblemNumber(problemPrefix(problemPrefixRow), sequence),
        roles: [
          ...(createdByUserId === u ? ["reporter"] : []),
          ...(ownerUserId === u ? ["owner"] : []),
        ],
        ...row,
      }),
    );
    const problemActions = await collect(
      "problemActions",
      (cursor) =>
        this.prisma.problemEvent.findMany({
          where: {
            actorUserId: u,
            problem: { is: { AND: scopes } },
            id: { gt: cursor ?? "" },
          },
          orderBy: { id: "asc" },
          take: batch,
          select: {
            id: true,
            action: true,
            createdAt: true,
            problem: { select: { sequence: true } },
          },
        }),
      (row) => ({
        problem: formatProblemNumber(
          problemPrefix(problemPrefixRow),
          row.problem.sequence,
        ),
        action: row.action,
        createdAt: row.createdAt,
      }),
    );
    counts.problems = problems.length;
    counts.problemActions = problemActions.length;
    zip.file("problems.json", json({ problems, actions: problemActions }));
    problems.length = 0;
    problemActions.length = 0;

    // Paket 3.4 (§19): changes the person requested or owns, their CAB votes and actions.
    const changePrefixRow = await this.prisma.appSetting.findUnique({
      where: { key: settingKeys.privateChangesNumberPrefix },
      select: { value: true },
    });
    const changes = await collect(
      "changes",
      (cursor) =>
        this.prisma.changeRequest.findMany({
          where: {
            OR: [{ requesterUserId: u }, { ownerUserId: u }],
            id: { gt: cursor ?? "" },
          },
          orderBy: { id: "asc" },
          take: batch,
          select: {
            id: true,
            sequence: true,
            title: true,
            description: true,
            reason: true,
            type: true,
            status: true,
            risk: true,
            plannedStart: true,
            plannedEnd: true,
            outcome: true,
            reviewNotes: true,
            cancelReason: true,
            requesterUserId: true,
            ownerUserId: true,
            createdAt: true,
            closedAt: true,
          },
        }),
      ({ id: _id, sequence, requesterUserId, ownerUserId, ...row }) => ({
        number: formatChangeNumber(changePrefix(changePrefixRow), sequence),
        roles: [
          ...(requesterUserId === u ? ["requester"] : []),
          ...(ownerUserId === u ? ["owner"] : []),
        ],
        ...row,
      }),
    );
    const changeVotes = await collect(
      "changeVotes",
      (cursor) =>
        this.prisma.changeApproval.findMany({
          where: { approverUserId: u, id: { gt: cursor ?? "" } },
          orderBy: { id: "asc" },
          take: batch,
          select: {
            id: true,
            round: true,
            decision: true,
            comment: true,
            decidedAt: true,
            change: { select: { sequence: true } },
          },
        }),
      ({ id: _id, change, ...row }) => ({
        change: formatChangeNumber(
          changePrefix(changePrefixRow),
          change.sequence,
        ),
        ...row,
      }),
    );
    const changeActions = await collect(
      "changeActions",
      (cursor) =>
        this.prisma.changeEvent.findMany({
          where: { actorUserId: u, id: { gt: cursor ?? "" } },
          orderBy: { id: "asc" },
          take: batch,
          select: {
            id: true,
            action: true,
            createdAt: true,
            change: { select: { sequence: true } },
          },
        }),
      (row) => ({
        change: formatChangeNumber(
          changePrefix(changePrefixRow),
          row.change.sequence,
        ),
        action: row.action,
        createdAt: row.createdAt,
      }),
    );
    counts.changes = changes.length;
    counts.changeVotes = changeVotes.length;
    counts.changeActions = changeActions.length;
    zip.file(
      "changes.json",
      json({ changes, votes: changeVotes, actions: changeActions }),
    );
    changes.length = 0;
    changeVotes.length = 0;
    changeActions.length = 0;

    const audit = await collect(
      "audit",
      (cursor) =>
        this.prisma.auditLog.findMany({
          where: {
            OR: [{ actorUserId: u }, { entityId: u }],
            id: { gt: cursor ?? "" },
          },
          orderBy: { id: "asc" },
          take: batch,
          select: {
            id: true,
            action: true,
            entityType: true,
            entityId: true,
            actorUserId: true,
            metadata: true,
            createdAt: true,
          },
        }),
      (row) => ({
        action: row.action,
        entityType: row.entityType,
        aboutYou: row.entityId === u,
        byYou: row.actorUserId === u,
        details: row.metadata,
        createdAt: row.createdAt,
      }),
    );
    counts.audit = audit.length;
    zip.file("audit.json", json(audit));
    audit.length = 0;

    // Attachments the person uploaded (within the size budget).
    let attachmentsIncluded = 0;
    let attachmentsSkipped = 0;
    let attachmentBytes = 0;
    const skipped: unknown[] = [];
    if (options.includeAttachments) {
      if (budget.expired() || budget.exhausted) {
        skipped.push({
          reason: "time_budget",
          detail: "attachments not started",
        });
      } else {
        let attachmentCursor: string | undefined;
        for (;;) {
          const attachments = await this.prisma.ticketAttachment.findMany({
            where: { uploadedByUserId: u, id: { gt: attachmentCursor ?? "" } },
            orderBy: { id: "asc" },
            take: batch,
            select: {
              id: true,
              originalName: true,
              storagePath: true,
              sizeBytes: true,
              ticket: { select: { ticketNumber: true } },
            },
          });
          if (attachments.length === 0) break;
          let stop = false;
          for (const attachment of attachments) {
            if (budget.expired()) {
              skipped.push({
                reason: "time_budget",
                detail: "attachments stopped",
              });
              stop = true;
              break;
            }
            if (
              attachmentBytes + attachment.sizeBytes >
              options.maxAttachmentBytes
            ) {
              attachmentsSkipped += 1;
              skipped.push({
                ticketNumber: attachment.ticket.ticketNumber,
                name: attachment.originalName,
                reason: "size_limit",
              });
              continue;
            }
            const contents = await this.attachmentStorage
              .read(attachment.storagePath)
              .catch(() => null);
            if (contents === null) {
              attachmentsSkipped += 1;
              skipped.push({
                ticketNumber: attachment.ticket.ticketNumber,
                name: attachment.originalName,
                reason: "file_missing",
              });
              continue;
            }
            zip.file(
              `attachments/${safeName(attachment.ticket.ticketNumber)}/${attachment.id}-${safeName(attachment.originalName)}`,
              contents,
            );
            attachmentsIncluded += 1;
            attachmentBytes += contents.length;
          }
          if (stop || attachments.length < batch) break;
          attachmentCursor = attachments[attachments.length - 1]!.id;
        }
      }
      if (skipped.length > 0)
        zip.file("attachments/skipped.json", json(skipped));
    }

    const snapshot = budget.snapshot();
    const truncations = budget.truncations();
    const notBuilt = budget.notBuilt();
    const truncated = truncations.length > 0 || notBuilt.length > 0;
    const summary: ExportSummary = {
      counts,
      attachmentsIncluded,
      attachmentsSkipped,
      attachmentBytes,
      truncated,
      truncations,
      notBuilt,
      rows: snapshot.rows,
      contentBytes: snapshot.bytes,
      elapsedMs: snapshot.elapsedMs,
    };

    // W3.51: the manifest is the one file that always exists, so a reader can
    // tell a complete export from a cut one without comparing counts by hand.
    zip.file(
      "manifest.json",
      json({
        format: exportManifestFormat,
        generatedAt: options.now,
        subjectUserId: u,
        exportedBy: options.exportedByName,
        includeAttachments: options.includeAttachments,
        includeInternalNotes: options.includeInternalNotes,
        limits: options.limits,
        totals: {
          rows: snapshot.rows,
          contentBytes: snapshot.bytes,
          elapsedMs: snapshot.elapsedMs,
        },
        attachments: {
          included: attachmentsIncluded,
          skipped: attachmentsSkipped,
          bytes: attachmentBytes,
          limitBytes: options.maxAttachmentBytes,
        },
        truncated,
        truncatedCategories: truncations,
        notBuiltCategories: notBuilt,
      }),
    );

    zip.file(
      "README.txt",
      readme(options, counts, {
        attachmentsIncluded,
        attachmentsSkipped,
        truncations,
        notBuilt,
      }),
    );
    return { zip, summary };
  }
}

function problemPrefix(row: { value: unknown } | null): string {
  return typeof row?.value === "string"
    ? row.value
    : problemDefaults.numberPrefix;
}

function changePrefix(row: { value: unknown } | null): string {
  return typeof row?.value === "string"
    ? row.value
    : changeDefaults.numberPrefix;
}

/** JSON size of one row, as it will appear in the archive (bytes, not characters). */
function byteLength(value: unknown): number {
  return Buffer.byteLength(
    JSON.stringify(value, bigintReplacer) ?? "null",
    "utf8",
  );
}

function bigintReplacer(_key: string, item: unknown): unknown {
  return typeof item === "bigint" ? item.toString() : item;
}

function json(value: unknown): string {
  return `${JSON.stringify(value, bigintReplacer, 2)}\n`;
}

export function csv(
  header: readonly string[],
  rows: readonly (readonly unknown[])[],
): string {
  const cell = (value: unknown) => {
    const text =
      value instanceof Date
        ? value.toISOString()
        : value === null || value === undefined
          ? ""
          : String(value);
    // Neutralise spreadsheet formulas (CSV injection).
    const safe = /^[=+\-@\t\r]/.test(text) ? `'${text}` : text;
    return `"${safe.replace(/"/g, '""')}"`;
  };
  return `\uFEFF${[header, ...rows].map((row) => row.map(cell).join(";")).join("\r\n")}\r\n`;
}

/** Control characters (U+0000–U+001F) → '_', without a control-character regex (no-control-regex). */
function stripControlCharacters(value: string): string {
  let out = "";
  for (const char of value) out += char.charCodeAt(0) < 0x20 ? "_" : char;
  return out;
}

export function safeName(value: string): string {
  const cleaned = stripControlCharacters(value.normalize("NFC"))
    .replace(/[\\/:*?"<>|]/g, "_")
    .replace(/^\.+/, "_")
    .trim();
  return (cleaned.length === 0 ? "file" : cleaned).slice(0, 120);
}

const reasonLabels: Readonly<Record<ExportBudgetReason, string>> = {
  row_budget: "row limit / ograničenje broja zapisa",
  byte_budget: "size limit / ograničenje veličine",
  time_budget: "time limit / vremensko ograničenje",
};

function readme(
  options: ExportBuildOptions,
  counts: Readonly<Record<string, number>>,
  attachments: {
    attachmentsIncluded: number;
    attachmentsSkipped: number;
    truncations: readonly ExportCategoryTruncation[];
    notBuilt: readonly ExportNotBuilt[];
  },
): string {
  const date = options.now.toISOString();
  const list = Object.entries(counts)
    .map(([key, value]) => `  - ${key}: ${value}`)
    .join("\n");
  const notes = options.includeInternalNotes
    ? "uključene / included"
    : "nisu uključene / not included";
  const truncated =
    attachments.truncations.length > 0 || attachments.notBuilt.length > 0;
  const cutLines = [
    ...attachments.truncations.map(
      (item) =>
        `  - ${item.category}: ${item.included} (${reasonLabels[item.reason]}) — ostatak nije uključen / rest not included`,
    ),
    ...attachments.notBuilt.map(
      (item) =>
        `  - ${item.category}: 0 (${reasonLabels[item.reason]}) — nije ni čitan / not read`,
    ),
  ];
  return [
    "IZVOZ LIČNIH PODATAKA / PERSONAL DATA EXPORT",
    "",
    `Datum / Date: ${date}`,
    `Izvezao / Exported by: ${options.exportedByName}`,
    `Format / Format: ${exportManifestFormat}`,
    "",
    "BOSANSKI",
    "Paket sadrži lične podatke koje sistem za podršku (help desk) obrađuje o vama, u mašinski",
    "čitljivom formatu (JSON; tiketi i u CSV formatu, UTF-8). Fajlovi:",
    "  profile.json – profil, organizaciona jedinica, uloge, grupe, postavke obavještenja",
    "  tickets.json / tickets.csv – tiketi koje ste podnijeli",
    "  messages.json – javne poruke na vašim tiketima (drugi autori su prikazani ulogom)",
    "  authored.json – poruke i bilješke koje ste vi napisali",
    "  activity.json – vaše radnje na tiketima, evidencija vremena, spominjanja",
    "  sessions.json – prijave (vrijeme, IP adresa, preglednik)",
    "  notifications.json – obavještenja",
    "  problems.json – problemi koje ste prijavili ili vodite i vaše radnje na njima",
    "  changes.json – promjene koje ste tražili ili vodite, vaši CAB glasovi i radnje",
    "  audit.json – zapisi revizije gdje ste akter ili predmet",
    "  manifest.json – šta je u paketu, koliko čega i da li je nešto izostavljeno",
    "  attachments/ – prilozi koje ste vi priložili",
    `Interne bilješke drugih zaposlenih: ${notes.split(" / ")[0]}. One su izostavljene zadano radi zaštite`,
    "prava drugih lica. Podaci obrisani po politici zadržavanja više ne postoje i nisu u paketu.",
    ...(truncated
      ? [
          "",
          "PAŽNJA: ovaj izvoz je SKRAĆEN. Sistem ima ograničenje na ukupan broj zapisa,",
          "ukupnu veličinu i trajanje izrade izvoza. Sljedeće kategorije nisu potpune:",
          ...cutLines,
          "Zatražite izvoz u više dijelova ili kontaktirajte administratora za potpun skup podataka.",
        ]
      : []),
    "",
    "ENGLISH",
    "This package contains the personal data the help desk processes about you, in a",
    "machine-readable format (JSON; tickets also as CSV, UTF-8). See the file list above.",
    `Internal notes written by other staff: ${notes.split(" / ")[1]}. They are omitted by default to`,
    "protect the rights of others. Data deleted under the retention policy no longer exists.",
    ...(truncated
      ? [
          "",
          "NOTICE: this export is TRUNCATED. The system caps the total number of records, the",
          "total size and the build time. The following categories are incomplete:",
          ...cutLines,
          "Request the export in parts, or ask an administrator for the complete data set.",
        ]
      : []),
    "",
    "Broj zapisa / Record counts:",
    list,
    `  - attachments: ${attachments.attachmentsIncluded} (preskočeno / skipped: ${attachments.attachmentsSkipped})`,
    "",
  ].join("\n");
}
