import { Injectable } from '@nestjs/common';
import { PrismaService } from '../../common/prisma/prisma.service';
import { SettingsService } from '../settings/settings.service';
import { settingKeys } from '../settings/setting-keys';
import {
  securityAuditWebhookActionPrefixes,
  securityAuditWebhookIntervalMs,
  securityAuditWebhookStateId,
} from './security-audit-webhook.constants';
import type { AuditWebhookQuarantineCounts } from './security-audit-webhook.delivery';
import { buildAuditWebhookStatus, type SecurityAuditWebhookStatus } from './security-audit-webhook.status-model';

/** Read side for the Security metrics card (SUPER_ADMIN). Reads only; the worker writes the state. */
@Injectable()
export class SecurityAuditWebhookStatusService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly settings: SettingsService,
  ) {}

  async read(now: Date = new Date()): Promise<SecurityAuditWebhookStatus> {
    const [enabled, state, pending, expired] = await Promise.all([
      this.settings.getSetting(settingKeys.privateSecurityAuditWebhookEnabled),
      this.prisma.securityAuditWebhookState.findUnique({ where: { id: securityAuditWebhookStateId } }),
      this.prisma.securityAuditWebhookDeadLetter.count({ where: { state: 'PENDING' } }),
      this.prisma.securityAuditWebhookDeadLetter.count({ where: { state: 'EXPIRED' } }),
    ]);
    const quarantine: AuditWebhookQuarantineCounts = { pending, expired };
    // W3.85 (`BA-security-audit-webhook-10`): the backlog is two cheap queries, not a
    // database analysis - "how many exportable events sit behind the cursor, and how
    // old is the oldest one". The `state: ok` word alone could not distinguish "the
    // receiver has everything" from "nothing is being delivered", and the operator
    // should not need table access to tell those apart.
    const backlog = await this.readBacklog(state?.cursorCreatedAt ?? null, state?.cursorId ?? null, now);
    return buildAuditWebhookStatus({
      enabled: enabled === true,
      now,
      state,
      quarantine,
      backlog,
      tickIntervalMinutes: securityAuditWebhookIntervalMs / 60_000,
    });
  }

  private async readBacklog(
    cursorCreatedAt: Date | null,
    cursorId: string | null,
    now: Date,
  ): Promise<{ events: number; oldestAt: Date | null }> {
    const where = {
      AND: [
        { OR: securityAuditWebhookActionPrefixes.map((prefix) => ({ action: { startsWith: prefix } })) },
        { createdAt: { lte: now } },
        ...(cursorCreatedAt === null || cursorId === null
          ? []
          : [
              {
                OR: [
                  { createdAt: { gt: cursorCreatedAt } },
                  { createdAt: cursorCreatedAt, id: { gt: cursorId } },
                ],
              },
            ]),
      ],
    };
    const [events, oldest] = await Promise.all([
      this.prisma.auditLog.count({ where }),
      this.prisma.auditLog.findFirst({
        where,
        orderBy: [{ createdAt: 'asc' }, { id: 'asc' }],
        select: { createdAt: true },
      }),
    ]);
    return { events, oldestAt: oldest?.createdAt ?? null };
  }
}
