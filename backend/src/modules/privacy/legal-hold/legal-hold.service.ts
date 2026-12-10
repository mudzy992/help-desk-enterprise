import { Injectable } from '@nestjs/common';
import { PrismaService } from '../../../common/prisma/prisma.service';
import { auditLogActions, auditLogEntityTypes } from '../../audit-log/audit-log.constants';
import { recordAuditEntry } from '../../audit-log/record-audit-entry';
import type { PrivacyActor } from '../privacy-actor';
import { privacyErrorCodes } from '../privacy.constants';
import { PrivacyError } from '../privacy.error';
import { integrationRetentionLegalHoldLockKey } from './integration-retention-hold-lock';
import {
  clampPrivacyLimit,
  decodePrivacyCursor,
  toPrivacyPage,
  type PrivacyCursor,
  type PrivacyPage,
  type PrivacyPageQuery,
} from '../listing/privacy-page';

export type LegalHoldTarget = 'ticket' | 'user';

export type LegalHoldView = {
  readonly target: LegalHoldTarget;
  readonly id: string;
  /** Ticket number or the user's display name. */
  readonly label: string;
  readonly heldAt: string;
  readonly reason: string | null;
};

/**
 * W3.54 (`BA-privacy-11`): holds live in two tables and are shown as one register.
 * The merge order is fixed — `heldAt desc`, then `ticket` before `user`, then
 * `id desc` — and the cursor encodes the tuple (`<target>:<id>`) so the page
 * boundary is stable across both tables.
 */
const holdTargets: readonly LegalHoldTarget[] = ['ticket', 'user'];

function isHoldTarget(value: string): value is LegalHoldTarget {
  return (holdTargets as readonly string[]).includes(value);
}

function holdCompare(a: LegalHoldView, b: LegalHoldView): number {
  const byTime = b.heldAt.localeCompare(a.heldAt);
  if (byTime !== 0) return byTime;
  if (a.target !== b.target) return a.target === 'ticket' ? -1 : 1;
  return b.id.localeCompare(a.id);
}

/**
 * Paket 2.6 (§7.4): a legal hold blocks retention of a ticket (all
 * categories; a held requester protects all of their tickets) and the
 * anonymization of a user. Setting and clearing need a reason and are audited.
 */
@Injectable()
export class LegalHoldService {
  constructor(private readonly prisma: PrismaService) {}

  async list(page: PrivacyPageQuery = {}): Promise<PrivacyPage<LegalHoldView>> {
    const limit = clampPrivacyLimit(page.limit);
    const cursor = decodePrivacyCursor(page.cursor);
    const ticketAfter = this.unionAfter('ticket', cursor);
    const userAfter = this.unionAfter('user', cursor);
    const [tickets, users, ticketTotal, userTotal] = await Promise.all([
      this.prisma.ticket.findMany({
        where: { AND: [{ legalHoldAt: { not: null } }, ticketAfter] },
        select: { id: true, ticketNumber: true, legalHoldAt: true, legalHoldReason: true },
        orderBy: [{ legalHoldAt: 'desc' }, { id: 'desc' }],
        take: limit + 1,
      }),
      this.prisma.user.findMany({
        where: { AND: [{ legalHoldAt: { not: null } }, userAfter] },
        select: { id: true, displayName: true, legalHoldAt: true, legalHoldReason: true },
        orderBy: [{ legalHoldAt: 'desc' }, { id: 'desc' }],
        take: limit + 1,
      }),
      this.prisma.ticket.count({ where: { legalHoldAt: { not: null } } }),
      this.prisma.user.count({ where: { legalHoldAt: { not: null } } }),
    ]);
    const rows: LegalHoldView[] = [
      ...tickets.map((row) => ({
        target: 'ticket' as const,
        id: row.id,
        label: row.ticketNumber,
        heldAt: row.legalHoldAt!.toISOString(),
        reason: row.legalHoldReason,
      })),
      ...users.map((row) => ({
        target: 'user' as const,
        id: row.id,
        label: row.displayName,
        heldAt: row.legalHoldAt!.toISOString(),
        reason: row.legalHoldReason,
      })),
    ].sort(holdCompare);
    return toPrivacyPage({
      rows,
      limit,
      total: ticketTotal + userTotal,
      cursorOf: (row) => ({ k: row.heldAt, id: `${row.target}:${row.id}` }),
    });
  }

  /**
   * Keyset predicate for the merged register, expressed per table. `ticket` sorts
   * before `user` on equal `heldAt`, so a cursor that sits on a ticket still lets
   * every user row with the same instant through.
   */
  private unionAfter(
    target: LegalHoldTarget,
    cursor: PrivacyCursor | null,
  ): Record<string, unknown> {
    if (cursor === null) return {};
    const [cursorTarget, id] = cursor.id.split(':', 2);
    if (cursorTarget === undefined || id === undefined || !isHoldTarget(cursorTarget)) {
      throw new PrivacyError(privacyErrorCodes.invalidInput, { field: 'cursor' });
    }
    const at = new Date(cursor.k);
    // Rows come after the cursor when they are older, or share the instant but
    // sort later: `ticket` before `user`, and within one table by `id desc`.
    const clauses: Record<string, unknown>[] = [{ legalHoldAt: { lt: at } }];
    if (target > cursorTarget) clauses.push({ legalHoldAt: at });
    else if (target === cursorTarget) clauses.push({ AND: [{ legalHoldAt: at }, { id: { lt: id } }] });
    return { OR: clauses };
  }

  async set(target: LegalHoldTarget, id: string, reason: string, actor: PrivacyActor, now = new Date()): Promise<LegalHoldView> {
    return this.change(target, id, actor, now, { reason });
  }

  async clear(target: LegalHoldTarget, id: string, reason: string, actor: PrivacyActor, now = new Date()): Promise<void> {
    await this.change(target, id, actor, now, { clearReason: reason });
  }

  private async change(
    target: LegalHoldTarget,
    id: string,
    actor: PrivacyActor,
    now: Date,
    input: { readonly reason?: string; readonly clearReason?: string },
  ): Promise<LegalHoldView> {
    const setting = input.reason !== undefined;
    return this.prisma.$transaction(async (transaction) => {
      // Serialize setting/clearing holds against integration payload retention.
      await transaction.$executeRaw`SELECT pg_advisory_xact_lock(${integrationRetentionLegalHoldLockKey})`;
      let view: LegalHoldView;
      let organizationalUnitId: string | null = null;
      if (target === 'ticket') {
        // The UI sends the ticket number people know ("HD-…"); the id works too.
        const ticket = await transaction.ticket.findFirst({
          where: { OR: [{ id }, { ticketNumber: id }] },
          select: { id: true, ticketNumber: true, legalHoldAt: true, originUnitId: true, contentRedactedAt: true },
        });
        if (ticket === null) throw new PrivacyError(privacyErrorCodes.notFound);
        if (setting === (ticket.legalHoldAt !== null)) throw new PrivacyError(privacyErrorCodes.invalidTransition);
        id = ticket.id;
        await transaction.ticket.update({
          where: { id },
          data: setting
            ? { legalHoldAt: now, legalHoldReason: input.reason, legalHoldById: actor.principal.subjectId }
            : { legalHoldAt: null, legalHoldReason: null, legalHoldById: null },
        });
        organizationalUnitId = ticket.originUnitId;
        view = { target, id, label: ticket.ticketNumber, heldAt: now.toISOString(), reason: input.reason ?? null };
      } else {
        const user = await transaction.user.findUnique({
          where: { id },
          select: { id: true, displayName: true, legalHoldAt: true, anonymizedAt: true },
        });
        if (user === null) throw new PrivacyError(privacyErrorCodes.notFound);
        if (setting && user.anonymizedAt !== null) throw new PrivacyError(privacyErrorCodes.invalidTransition);
        if (setting === (user.legalHoldAt !== null)) throw new PrivacyError(privacyErrorCodes.invalidTransition);
        await transaction.user.update({
          where: { id },
          data: setting ? { legalHoldAt: now, legalHoldReason: input.reason } : { legalHoldAt: null, legalHoldReason: null },
        });
        view = { target, id, label: user.displayName, heldAt: now.toISOString(), reason: input.reason ?? null };
      }
      await recordAuditEntry(transaction as never, {
        action: setting ? auditLogActions.privacyLegalHoldSet : auditLogActions.privacyLegalHoldCleared,
        entityType: target === 'ticket' ? auditLogEntityTypes.ticket : auditLogEntityTypes.user,
        entityId: id,
        // The reason is the admin's own text about a case; it stays in the audit trail.
        metadata: { target, reason: (input.reason ?? input.clearReason ?? '').slice(0, 500) },
        actorUserId: actor.principal.subjectId,
        requestId: actor.requestId,
        organizationalUnitId,
      });
      return view;
    });
  }
}
