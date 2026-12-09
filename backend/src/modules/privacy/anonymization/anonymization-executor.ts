import { DbNull } from '@prisma/client/runtime/client';
import { randomUUID } from 'node:crypto';
import type { PrismaService } from '../../../common/prisma/prisma.service';
import { enqueueStorageDeletion, storageDeletionNamespaces } from '../../../common/storage-write/storage-deletion';
import { changeLogActorErasedLabel } from '../../change-log/change-log.constants';
import { enterChangeLogMaintenance } from '../../change-log/enter-change-log-maintenance';
import {
  hasSuperAdminRole,
  lockActiveSuperAdminInvariant,
} from '../../users/super-admin-invariant';
import { anonymizationBlockReasons, privacyLimits } from '../privacy.constants';
import { changeMentionTokens, changeScrubbableColumns } from './change-mentions';
import { collectChangeMentions, scrubChangeMentions } from './scrub-change-mentions';
import {
  collectKnowledgeMentions,
  knowledgeMentionTokens,
} from './knowledge-mentions';
import { scrubKnowledgeMentions } from './scrub-knowledge-mentions';
import { scrubProblemMentions } from './scrub-problem-mentions';
import { collectReportMentions } from './report-mentions';
import { scrubReportMentions } from './scrub-report-mentions';
import { problemEventMentionSql, problemMentionTokens, problemMentionWhere, problemScrubbableColumns } from './problem-mentions';
import { replacementExample, type TextScrubber } from './text-scrubber';

export type AnonymizationSubject = {
  readonly userId: string;
  readonly email: string;
  readonly replacement: string;
  readonly scrubber: TextScrubber;
  readonly deleteOwnAttachments: boolean;
};

export type AnonymizationCounts = Record<string, number>;

export type AnonymizationResult = {
  readonly counts: AnonymizationCounts;
  /** Scheduled reports left without recipients (their owners are told, §6.2). */
  readonly pausedScheduleIds: readonly string[];
};

export type AnonymizationPreview = {
  readonly ticketsInScope: number;
  readonly ticketsOnLegalHold: number;
  readonly textReplacements: number;
  readonly examples: readonly string[];
  readonly counts: AnonymizationCounts;
};

const ticketChunk = 50;
const messageChunk = 500;

/**
 * Paket 2.6 (§6.2): the inventory of personal data of one user and how each
 * location is treated. Every step is idempotent (a scrubbed text has no more
 * matches, a deleted row is gone), so a crashed run simply starts again. The
 * `User` row itself is changed last, by the service, in one transaction.
 */
export class AnonymizationExecutor {
  // W3.48 (`BA-privacy-05`): the executor no longer talks to a store at all.
  // Every file it used to delete inline becomes a manifest row inside the same
  // transaction as the row change, and the reconciler deletes the file. Before,
  // a crash between `remove` and the row update left a blob no row referenced
  // (an orphan that was impossible to find) - and the reverse order was no
  // better, it left a download pointing at a missing file.
  constructor(private readonly prisma: PrismaService) {}

  /** Tickets the person appears on (requester, participant, author, mentioned, uploader, approver, time log). */
  async ticketScope(userId: string): Promise<{ readonly scrub: string[]; readonly held: string[] }> {
    const rows = await this.prisma.$queryRaw<{ id: string; held: boolean }[]>`
      SELECT t."id", (t."legalHoldAt" IS NOT NULL) AS "held"
      FROM "Ticket" t
      WHERE t."id" IN (
        SELECT "id" FROM "Ticket" WHERE "requesterId" = ${userId}
        UNION SELECT "ticketId" FROM "TicketParticipant" WHERE "userId" = ${userId}
        UNION SELECT "ticketId" FROM "TicketMessage" WHERE "authorUserId" = ${userId}
        UNION SELECT "ticketId" FROM "TicketMessageMention" WHERE "userId" = ${userId}
        UNION SELECT "ticketId" FROM "TicketAttachment" WHERE "uploadedByUserId" = ${userId}
        UNION SELECT "ticketId" FROM "TicketApproval" WHERE "approverUserId" = ${userId}
        UNION SELECT "ticketId" FROM "TicketTimeLog" WHERE "userId" = ${userId}
      )
      ORDER BY t."id"`;
    return {
      scrub: rows.filter((row) => !row.held).map((row) => row.id),
      held: rows.filter((row) => row.held).map((row) => row.id),
    };
  }

  async preview(subject: AnonymizationSubject): Promise<AnonymizationPreview> {
    const scope = await this.ticketScope(subject.userId);
    const examples: string[] = [];
    let replacements = 0;
    const note = (text: string | null | undefined) => {
      if (!text) return;
      const result = subject.scrubber.scrub(text);
      replacements += result.count;
      if (result.count > 0 && examples.length < privacyLimits.previewExamples) {
        const example = replacementExample(result.text, subject.replacement);
        if (example !== null) examples.push(example);
      }
    };
    await this.forEachTicketChunk(scope.scrub, async (ids) => {
      const tickets = await this.prisma.ticket.findMany({
        where: { id: { in: ids } },
        select: { title: true, description: true, formData: true, resolutionNote: true },
      });
      for (const ticket of tickets) {
        note(ticket.title);
        note(ticket.description);
        note(ticket.resolutionNote);
        replacements += subject.scrubber.scrubJson(ticket.formData).count;
      }
      await this.forEachMessageChunk(ids, async (messages) => {
        for (const message of messages) note(message.body);
      });
    });
    // W7.34: a problem the person is only named in is visible in the preview too.
    const problemTexts = await this.prisma.problem.findMany({
      where: {
        OR: [
          { createdByUserId: subject.userId },
          { ownerUserId: subject.userId },
          ...(scope.scrub.length > 0 ? [{ tickets: { some: { ticketId: { in: [...scope.scrub] } } } }] : []),
          problemMentionWhere(problemMentionTokens(subject.scrubber.identifiers)),
        ],
      },
      select: { id: true, title: true, description: true, rootCause: true, rcaWhys: true, workaround: true, resolution: true, cancelReason: true },
    });
    for (const problem of problemTexts) {
      for (const column of problemScrubbableColumns) note(problem[column]);
      replacements += subject.scrubber.scrubJson(problem.rcaWhys).count;
    }
    const problemEventIds = await this.prisma.$queryRaw<{ id: string }[]>(
      problemEventMentionSql(problemMentionTokens(subject.scrubber.identifiers)),
    );
    // BA-changes-17: a change the person is only named in is visible in the
    // preview too - the same selection the execution writes, so the operator's
    // number is the real number. Examples come from the change's own text; the
    // replicas (vote comments, events, notifications, calendar windows) are
    // counted only, because their text belongs to other people's records.
    const changeScope = await collectChangeMentions({
      prisma: this.prisma,
      userId: subject.userId,
      tokens: changeMentionTokens(subject.scrubber.identifiers),
    });
    for (const row of changeScope.changes) {
      for (const column of changeScrubbableColumns) note(row[column]);
    }
    const countReplicas = (texts: readonly (string | null | undefined)[]) => {
      for (const text of texts) if (text) replacements += subject.scrubber.scrub(text).count;
    };
    countReplicas(changeScope.changeVotes.map((vote) => vote.comment));
    countReplicas(changeScope.downtimeWindows.map((window) => window.message));
    for (const event of changeScope.changeEvents) {
      replacements += subject.scrubber.scrubJson(event.detail).count;
    }
    for (const notification of changeScope.changeNotifications) {
      countReplicas([notification.title, notification.body]);
      replacements += subject.scrubber.scrubJson(notification.payload).count;
    }
    for (const entry of changeScope.changeLogs) {
      countReplicas([entry.reason]);
      replacements += subject.scrubber.scrubJson(entry.diff).count;
    }
    // W7.87 (BA-knowledge-base-14): an article the person owns, reviews or is
    // only named in is visible in the preview too, together with its replicas -
    // the same selection the execution writes.
    const knowledgeScope = await collectKnowledgeMentions({
      prisma: this.prisma,
      userId: subject.userId,
      tokens: knowledgeMentionTokens(subject.scrubber.identifiers),
      linkedTicketIds: scope.scrub,
    });
    for (const article of knowledgeScope.articles) {
      note(article.title);
      note(article.body);
    }
    for (const feedback of knowledgeScope.feedbacks) {
      if (feedback.comment === null) continue;
      // Their own words are removed outright, so they always count as one
      // change; somebody else's comment is only scrubbed.
      if (feedback.userId === subject.userId) {
        replacements += Math.max(1, subject.scrubber.scrub(feedback.comment).count);
        continue;
      }
      countReplicas([feedback.comment]);
    }
    for (const notification of knowledgeScope.notifications) {
      countReplicas([notification.title, notification.body]);
      replacements += subject.scrubber.scrubJson(notification.payload).count;
    }
    for (const entry of knowledgeScope.changeLogs) {
      countReplicas([entry.reason]);
      replacements += subject.scrubber.scrubJson(entry.diff).count;
    }
    // W7.104 (BA-reports-13): the report footprint - manual triggers, run `skipped` JSON and the schedule
    // creator/updater - is selected here and passed to the execution, so the operator sees exactly the rows that
    // will be written.
    const reportScope = await collectReportMentions({ prisma: this.prisma, userId: subject.userId });
    const u = subject.userId;
    const [notificationsOwn, sessions, deliveries, roles, groups, savedViews, templates, followers, recipients, attachments, auditRows] =
      await Promise.all([
        this.prisma.notification.count({ where: { userId: u } }),
        this.prisma.userSession.count({ where: { userId: u } }),
        this.prisma.notificationEmailDelivery.count({ where: { userId: u } }),
        this.prisma.userRole.count({ where: { userId: u } }),
        this.prisma.groupMember.count({ where: { userId: u } }),
        this.prisma.savedView.count({ where: { userId: u } }),
        this.prisma.responseTemplate.count({ where: { ownerUserId: u } }),
        this.prisma.ticketParticipant.count({ where: { userId: u, role: { in: ['FOLLOWER', 'WATCHER'] } } }),
        this.prisma.reportScheduleRecipient.count({ where: { userId: u } }),
        this.prisma.ticketAttachment.count({ where: { uploadedByUserId: u } }),
        this.prisma.auditLog.count({ where: { OR: [{ actorUserId: u }, { entityId: u }] } }),
      ]);
    return {
      ticketsInScope: scope.scrub.length + scope.held.length,
      ticketsOnLegalHold: scope.held.length,
      textReplacements: replacements,
      examples,
      counts: {
        notificationsOwn,
        sessions,
        emailDeliveries: deliveries,
        roles,
        groups,
        savedViews,
        personalTemplates: templates,
        followerLinks: followers,
        reportRecipients: recipients,
        attachmentsUploaded: attachments,
        auditRowsLinked: auditRows,
        problemsNamed: problemTexts.length,
        problemEventDetailsNamed: problemEventIds.length,
        knowledgeArticlesNamed: knowledgeScope.articles.length,
        knowledgeFeedbacksNamed: knowledgeScope.feedbacks.length,
        knowledgeNotifications: knowledgeScope.notifications.length,
        reportRunsDetached: reportScope.runsTriggered.length,
        reportRunSkipped: reportScope.runsWithSkipped.length,
        reportSchedulesDetached:
          reportScope.schedulesCreated.length + reportScope.schedulesUpdated.length,
      },
    };
  }

  async execute(subject: AnonymizationSubject): Promise<AnonymizationResult> {
    const counts: AnonymizationCounts = {};
    const pausedScheduleIds: string[] = [];
    const add = (key: string, value: number) => {
      if (value > 0) counts[key] = (counts[key] ?? 0) + value;
    };
    const u = subject.userId;
    // Fail before any scrub/delete work if a concurrent role change raced the
    // service's initial blocker check.
    await this.assertNoSuperAdminRole(u);
    const scope = await this.ticketScope(u);
    add('ticketsOnLegalHoldSkipped', scope.held.length);
    const now = new Date();
    const { scrubber } = subject;

    await this.forEachTicketChunk(scope.scrub, async (ids) => {
      const tickets = await this.prisma.ticket.findMany({
        where: { id: { in: ids } },
        select: { id: true, title: true, description: true, formData: true, resolutionNote: true },
      });
      for (const ticket of tickets) {
        const title = scrubber.scrub(ticket.title);
        const description = scrubber.scrub(ticket.description);
        const note = ticket.resolutionNote === null ? null : scrubber.scrub(ticket.resolutionNote);
        const form = scrubber.scrubJson(ticket.formData);
        const changed = title.count + description.count + (note?.count ?? 0) + form.count;
        if (changed === 0) continue;
        await this.prisma.ticket.update({
          where: { id: ticket.id },
          data: {
            title: title.text,
            description: description.text,
            resolutionNote: note?.text ?? null,
            ...(form.count > 0 ? { formData: form.value as never } : {}),
          },
        });
        add('tickets', 1);
        add('textReplacements', changed);
      }
      await this.forEachMessageChunk(ids, async (messages) => {
        for (const message of messages) {
          const result = scrubber.scrub(message.body);
          if (result.count === 0) continue;
          await this.prisma.ticketMessage.update({
            where: { id: message.id },
            data: { body: result.text, redactedAt: now },
          });
          add('messages', 1);
          add('textReplacements', result.count);
        }
      });
      add('forwardReasons', await this.scrubColumn(scrubber, 'ticketForwardEvent', ids, ['reason']));
      add('timeLogs', await this.scrubColumn(scrubber, 'ticketTimeLog', ids, ['note', 'correctionReason', 'deleteReason']));
      add('approvals', await this.scrubColumn(scrubber, 'ticketApproval', ids, ['comment']));
      add('csat', await this.scrubColumn(scrubber, 'ticketCsat', ids, ['comment']));
      const activities = await this.prisma.ticketActivity.findMany({
        where: { ticketId: { in: ids }, NOT: { payload: { equals: DbNull } } },
        select: { id: true, payload: true },
      });
      for (const activity of activities) {
        const result = scrubber.scrubJson(activity.payload);
        if (result.count === 0) continue;
        await this.prisma.ticketActivity.update({ where: { id: activity.id }, data: { payload: result.value as never } });
        add('activities', 1);
      }
      // Notifications about these tickets (personal and group rows; the
      // person's own are deleted below). No userId filter: `NOT userId = u`
      // would also drop group rows (userId NULL) in SQL.
      const notifications = await this.prisma.notification.findMany({
        where: { ticketId: { in: ids } },
        select: { id: true, title: true, body: true, payload: true },
      });
      for (const notification of notifications) {
        const title = scrubber.scrub(notification.title);
        const body = notification.body === null ? null : scrubber.scrub(notification.body);
        const payload = scrubber.scrubJson(notification.payload);
        if (title.count + (body?.count ?? 0) + payload.count === 0) continue;
        await this.prisma.notification.update({
          where: { id: notification.id },
          data: {
            title: title.text,
            body: body?.text ?? null,
            ...(payload.count > 0 ? { payload: payload.value as never } : {}),
          },
        });
        add('notificationsScrubbed', 1);
      }
    });

    // Attachments the person uploaded (kept by default: business content).
    const held = new Set(scope.held);
    const attachments = await this.prisma.ticketAttachment.findMany({
      where: { uploadedByUserId: u },
      select: { id: true, ticketId: true, originalName: true, storagePath: true, sizeBytes: true },
    });
    for (const attachment of attachments) {
      if (held.has(attachment.ticketId)) continue;
      if (subject.deleteOwnAttachments) {
        await this.prisma.$transaction(async (tx) => {
          await enqueueStorageDeletion(tx, {
            id: randomUUID(),
            namespace: storageDeletionNamespaces.attachment,
            key: attachment.id,
            storageKey: attachment.storagePath,
            sizeBytes: attachment.sizeBytes ?? 0,
          });
          await tx.ticketAttachment.delete({ where: { id: attachment.id } });
        });
        add('attachmentsDeleted', 1);
        continue;
      }
      const name = scrubber.scrub(attachment.originalName);
      if (name.count > 0) {
        await this.prisma.ticketAttachment.update({ where: { id: attachment.id }, data: { originalName: name.text } });
        add('attachmentNames', 1);
      }
    }

    // Rows that only exist for the person: deleted.
    add('notificationsDeleted', (await this.prisma.notification.deleteMany({ where: { userId: u } })).count);
    add('notificationReceipts', (await this.prisma.notificationReceipt.deleteMany({ where: { userId: u } })).count);
    add('emailDeliveries', (await this.prisma.notificationEmailDelivery.deleteMany({ where: { userId: u } })).count);
    add('digestItems', (await this.prisma.notificationDigestItem.deleteMany({ where: { userId: u } })).count);
    add('notificationPreferences', (await this.prisma.userNotificationPreference.deleteMany({ where: { userId: u } })).count);
    add('notificationSchedule', (await this.prisma.userNotificationSchedule.deleteMany({ where: { userId: u } })).count);
    add('sessions', (await this.prisma.userSession.deleteMany({ where: { userId: u } })).count);
    add('mfa', (await this.prisma.userMfa.deleteMany({ where: { userId: u } })).count);
    add('recoveryCodes', (await this.prisma.userMfaRecoveryCode.deleteMany({ where: { userId: u } })).count);
    add('passwordHistory', (await this.prisma.userPasswordHistory.deleteMany({ where: { userId: u } })).count);
    // Role and group assignments are removed atomically with the final user
    // authorization-version bump in AnonymizationService.finalizeUser.
    add('savedViews', (await this.prisma.savedView.deleteMany({ where: { userId: u } })).count);
    add('personalTemplates', (await this.prisma.responseTemplate.deleteMany({ where: { ownerUserId: u } })).count);
    add(
      'followerLinks',
      (await this.prisma.ticketParticipant.deleteMany({ where: { userId: u, role: { in: ['FOLLOWER', 'WATCHER'] } } })).count,
    );
    add('confidentialGrants', (await this.prisma.ticketConfidentialGrant.deleteMany({ where: { userId: u } })).count);

    // Paket 2.9 (K3, §7): out of every rotation; future overrides and pending
    // swaps go, past overrides stay (they point at the pseudonymised user).
    const onCallNow = new Date();
    add('onCallRotations', (await this.prisma.onCallRotationMember.deleteMany({ where: { userId: u } })).count);
    add(
      'onCallOverrides',
      (await this.prisma.onCallOverride.deleteMany({ where: { userId: u, endsAt: { gt: onCallNow } } })).count,
    );
    add(
      'onCallSwaps',
      (
        await this.prisma.onCallSwapRequest.updateMany({
          where: { status: 'PENDING', OR: [{ requesterId: u }, { colleagueId: u }] },
          data: { status: 'CANCELLED', decidedAt: onCallNow },
        })
      ).count,
    );
    add('onCallCalendarTokens', (await this.prisma.onCallCalendarToken.deleteMany({ where: { userId: u } })).count);
    await this.prisma.onCallSchedule.updateMany({ where: { ownerUserId: u }, data: { ownerUserId: null } });
    // W7.87 (BA-knowledge-base-14): the knowledge part moved into
    // `scrub-knowledge-mentions.ts` - articles they own, review or are named in,
    // their own comments (removed) and other people's comments naming them
    // (scrubbed), the notification copies, the change-log snapshots, the source
    // pointers into their tickets and their intercept history.
    const knowledgeCounts = await scrubKnowledgeMentions({
      prisma: this.prisma,
      userId: u,
      scrubber,
      linkedTicketIds: scope.scrub,
    });
    add('knowledgeArticles', knowledgeCounts.knowledgeArticles);
    add('knowledgeFeedbacks', knowledgeCounts.knowledgeFeedbacks);
    add('knowledgeNotifications', knowledgeCounts.knowledgeNotifications);
    add('knowledgeChangeLogs', knowledgeCounts.knowledgeChangeLogs);
    add('knowledgeSourceLinks', knowledgeCounts.knowledgeSourceLinks);
    add('knowledgeIntercepts', knowledgeCounts.knowledgeIntercepts);

    // Paket 2.9 (K2, §7): acknowledgements are deleted; the report keeps counting them.
    const acknowledgedAnnouncements = await this.prisma.announcementAcknowledgement.findMany({
      where: { userId: u },
      select: { announcementId: true },
    });
    for (const { announcementId } of acknowledgedAnnouncements) {
      await this.prisma.announcement.update({
        where: { id: announcementId },
        data: { anonymizedAcknowledgements: { increment: 1 } },
      });
    }
    add('announcementAcknowledgements', (await this.prisma.announcementAcknowledgement.deleteMany({ where: { userId: u } })).count);
    add('announcementDismissals', (await this.prisma.announcementDismissal.deleteMany({ where: { userId: u } })).count);

    // Scheduled reports: remove the recipient, pause schedules left without one.
    const recipientRows = await this.prisma.reportScheduleRecipient.findMany({ where: { userId: u }, select: { scheduleId: true } });
    if (recipientRows.length > 0) {
      await this.prisma.reportScheduleRecipient.deleteMany({ where: { userId: u } });
      add('reportRecipients', recipientRows.length);
      const toPause = await this.prisma.reportSchedule.findMany({
        where: { id: { in: recipientRows.map((row) => row.scheduleId) }, enabled: true, recipients: { none: {} } },
        select: { id: true },
      });
      if (toPause.length > 0) {
        await this.prisma.reportSchedule.updateMany({
          where: { id: { in: toPause.map((row) => row.id) } },
          data: { enabled: false },
        });
        add('reportSchedulesPaused', toPause.length);
        pausedScheduleIds.push(...toPause.map((row) => row.id));
      }
    }

    // W7.104 (BA-reports-13): the run log keeps its period, status, counters and skip reasons; the identity goes.
    // `reportRecipients`/`reportSchedulesPaused` above handle the living recipients, this handles the history.
    const reportCounts = await scrubReportMentions({
      prisma: this.prisma,
      userId: u,
      scope: await collectReportMentions({ prisma: this.prisma, userId: u }),
    });
    add('reportRunsDetached', reportCounts.reportRunsDetached);
    add('reportRunSkipped', reportCounts.reportRunSkipped);
    add('reportSchedulesDetached', reportCounts.reportSchedulesDetached);

    // Manual directory entry of the person.
    add(
      'manualDirectoryUsers',
      (await this.prisma.manualDirectoryUser.deleteMany({ where: { email: { equals: subject.email, mode: 'insensitive' } } })).count,
    );

    // Inbound e-mail log: sender address and the raw .eml are removed.
    const inbound = await this.prisma.inboundEmail.findMany({
      where: { fromAddress: { equals: subject.email, mode: 'insensitive' } },
      select: { id: true, subject: true, rawStorageKey: true },
    });
    for (const row of inbound) {
      const subjectText = scrubber.scrub(row.subject).text.slice(0, 200);
      // The raw .eml and the pointer to it go in one transaction: the row loses
      // `rawStorageKey` only together with the intent that deletes the file, so
      // the file can never become unreachable-but-present (or referenced-but-gone).
      await this.prisma.$transaction(async (tx) => {
        if (row.rawStorageKey !== null) {
          await enqueueStorageDeletion(tx, {
            id: randomUUID(),
            namespace: storageDeletionNamespaces.inboundRaw,
            key: row.id,
            storageKey: row.rawStorageKey,
          });
        }
        await tx.inboundEmail.update({
          where: { id: row.id },
          data: { fromAddress: null, rawStorageKey: null, subject: subjectText },
        });
      });
      add('inboundEmails', 1);
    }

    // W7.34 (BA-problems-16): problem texts, events, in-app copies and the
    // knowledge article a problem produced. The selection now also covers a
    // person who is only *named* in a problem they neither created nor own.
    const problemCounts = await scrubProblemMentions({
      prisma: this.prisma,
      userId: u,
      scrubber,
      linkedTicketIds: scope.scrub,
    });
    add('problems', problemCounts.problems);
    add('problemEvents', problemCounts.problemEvents);
    add('problemNotifications', problemCounts.problemNotifications);
    add('knowledgeArticles', problemCounts.knowledgeArticles);

    // BA-changes-17: the change part moved into `scrub-change-mentions.ts` - the
    // selection now also finds changes that merely name the person, the vote
    // comments on their changes, the change notifications and the calendar
    // window the change wrote into service-catalog.
    const changeCounts = await scrubChangeMentions({ prisma: this.prisma, userId: u, scrubber });
    add('changes', changeCounts.changes);
    add('changeVotes', changeCounts.changeVotes);
    add('changeEvents', changeCounts.changeEvents);
    add('changeNotifications', changeCounts.changeNotifications);
    add('downtimeWindows', changeCounts.downtimeWindows);
    add('changeLogs', changeCounts.changeLogs);

    // Change log entries about or by the person.
    const changeLogs = await this.prisma.changeLog.findMany({
      where: { OR: [{ entityId: u }, { actorUserId: u }] },
      select: { id: true, reason: true, diff: true, actorUserId: true, actorLabel: true },
    });
    if (changeLogs.length > 0) {
      /*
        W3.72 (`BA-clog-08`): `ChangeLog` is append-only. An erasure rewrites the
        rows that name the subject, so it has to open a named maintenance session —
        the rows are sealed, the rewrite is recorded in `ChangeLogMaintenance`, and
        the chain link to them stays verifiable.

        W3.73 (`BA-clog-09`): the actor snapshot is the person's name in every row
        they ever wrote, so it is personal data like any other. The label is
        replaced with a marker; `actorSubject` stays, because "the same actor did
        these rows" is accountability, not identity — and deleting the row to
        remove the name would break every later link in the chain.
      */
      await this.prisma.$transaction(async (transaction) => {
        await enterChangeLogMaintenance(transaction, 'anonymization: change log mentions');
        for (const row of changeLogs) {
          const reason = scrubber.scrub(row.reason);
          const diff = scrubber.scrubJson(row.diff);
          const eraseActorLabel =
            row.actorUserId === u &&
            row.actorLabel !== null &&
            row.actorLabel !== changeLogActorErasedLabel;
          if (reason.count + diff.count === 0 && !eraseActorLabel) continue;
          await transaction.changeLog.update({
            where: { id: row.id },
            data: {
              reason: reason.text,
              ...(diff.count > 0 ? { diff: diff.value as never } : {}),
              ...(eraseActorLabel ? { actorLabel: changeLogActorErasedLabel } : {}),
            },
          });
          add('changeLogs', 1);
        }
      });
    }
    return { counts, pausedScheduleIds };
  }

  private async assertNoSuperAdminRole(userId: string): Promise<void> {
    await this.prisma.$transaction(async (transaction) => {
      await lockActiveSuperAdminInvariant(transaction);
      if (await hasSuperAdminRole(transaction, userId)) {
        throw new Error(`blocked:${anonymizationBlockReasons.superAdmin}`);
      }
    });
  }

  private async scrubColumn(
    scrubber: TextScrubber,
    model: 'ticketForwardEvent' | 'ticketTimeLog' | 'ticketApproval' | 'ticketCsat',
    ticketIds: readonly string[],
    columns: readonly string[],
  ): Promise<number> {
    const delegate = this.prisma[model] as unknown as {
      findMany(args: unknown): Promise<Record<string, string | null>[]>;
      update(args: unknown): Promise<unknown>;
    };
    const select = Object.fromEntries([['id', true], ...columns.map((column) => [column, true])]);
    const rows = await delegate.findMany({ where: { ticketId: { in: [...ticketIds] } }, select });
    let changed = 0;
    for (const row of rows) {
      const data: Record<string, string> = {};
      for (const column of columns) {
        const value = row[column];
        if (typeof value !== 'string') continue;
        const result = scrubber.scrub(value);
        if (result.count > 0) data[column] = result.text;
      }
      if (Object.keys(data).length === 0) continue;
      await delegate.update({ where: { id: row.id }, data });
      changed += 1;
    }
    return changed;
  }

  private async forEachTicketChunk(ids: readonly string[], action: (chunk: string[]) => Promise<void>): Promise<void> {
    for (let index = 0; index < ids.length; index += ticketChunk) {
      await action(ids.slice(index, index + ticketChunk));
    }
  }

  private async forEachMessageChunk(
    ticketIds: readonly string[],
    action: (messages: { id: string; body: string }[]) => Promise<void>,
  ): Promise<void> {
    let cursor: string | undefined;
    for (;;) {
      const messages = await this.prisma.ticketMessage.findMany({
        where: { ticketId: { in: [...ticketIds] } },
        select: { id: true, body: true },
        orderBy: { id: 'asc' },
        take: messageChunk,
        ...(cursor === undefined ? {} : { cursor: { id: cursor }, skip: 1 }),
      });
      if (messages.length === 0) return;
      await action(messages);
      if (messages.length < messageChunk) return;
      cursor = messages[messages.length - 1].id;
    }
  }
}
