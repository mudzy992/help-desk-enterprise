import { Injectable } from '@nestjs/common';
import { PrismaService } from '../../common/prisma/prisma.service';
import { SettingsService } from '../settings/settings.service';
import { settingKeys } from '../settings/setting-keys';
import { securityAuditWebhookStateId } from './security-audit-webhook.constants';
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
    return buildAuditWebhookStatus({ enabled: enabled === true, now, state, quarantine });
  }
}
