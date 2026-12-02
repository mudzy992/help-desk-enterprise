import { PrismaService } from '../../../common/prisma/prisma.service';
import { auditLogEntityTypes } from '../../audit-log/audit-log.constants';
import { recordAuditEntry } from '../../audit-log/record-audit-entry';
import { buildChangeLogDiff } from '../../change-log/build-change-log-diff';
import {
  changeLogActions,
  changeLogEntityTypes,
} from '../../change-log/change-log.constants';
import { recordChangeLog } from '../../change-log/record-change-log';
import { insertSystemTicketEvent } from '../insert-system-ticket-event';
import type { TicketPersistedMessageSink } from '../collaboration.types';
import {
  confidentialAuditActions,
  confidentialChangeLogReasons,
} from './confidential.constants';
import type { TicketConfidentialConfiguration } from './confidential.types';
import { withChangeLog } from '../../change-log/change-log-transaction';

export async function recordConfidentialAccessAudit(
  prisma: PrismaService,
  input: {
    readonly ticketId: string;
    readonly organizationalUnitId: string;
    readonly actorUserId: string;
    readonly result: 'allowed' | 'denied' | 'break_glass';
    readonly via?: string;
    readonly reason?: string;
    readonly correlationId?: string;
    readonly configuration: TicketConfidentialConfiguration;
    readonly writeSystemEvent?: boolean;
    readonly messages?: TicketPersistedMessageSink;
  },
): Promise<void> {
  if (!input.configuration.auditViews && input.result === 'allowed') {
    return;
  }
  await withChangeLog(prisma, async (transaction) => {
    await recordChangeLog(transaction, {
      entityType: changeLogEntityTypes.ticket,
      entityId: input.ticketId,
      reason: changelogReason(input),
      actorUserId: input.actorUserId,
      diff: buildChangeLogDiff({
        action:
          input.result === 'break_glass'
            ? changeLogActions.create
            : changeLogActions.update,
        resourceType: changeLogEntityTypes.ticket,
        resourceId: input.ticketId,
        before: {},
        after: {
          result: input.result,
          ...(input.via === undefined ? {} : { via: input.via }),
          ...(input.correlationId === undefined ? {} : { correlationId: input.correlationId }),
          ...(input.reason === undefined || input.reason.length === 0
            ? {}
            : { reason: input.reason }),
        },
      }),
    });
  });
  await recordAuditEntry(prisma, {
    action: systemAction(input.result),
    entityType: auditLogEntityTypes.ticket,
    entityId: input.ticketId,
    metadata: {
      result: input.result,
      ...(input.via === undefined ? {} : { via: input.via }),
      ...(input.correlationId === undefined ? {} : { correlationId: input.correlationId }),
    },
    actorUserId: input.actorUserId,
    organizationalUnitId: input.organizationalUnitId,
  });
  if (input.writeSystemEvent === false) {
    return;
  }
  const event = await insertSystemTicketEvent(prisma, {
    ticketId: input.ticketId,
    action: systemAction(input.result),
    actorUserId: input.actorUserId,
  });
  input.messages?.push(event);
}

function changelogReason(input: {
  readonly result: 'allowed' | 'denied' | 'break_glass';
}): string {
  if (input.result === 'denied') {
    return confidentialChangeLogReasons.denied;
  }
  if (input.result === 'break_glass') {
    return confidentialChangeLogReasons.breakGlass;
  }
  return confidentialChangeLogReasons.viewed;
}

function systemAction(result: 'allowed' | 'denied' | 'break_glass'): string {
  if (result === 'denied') {
    return confidentialAuditActions.denied;
  }
  if (result === 'break_glass') {
    return confidentialAuditActions.breakGlass;
  }
  return confidentialAuditActions.viewed;
}
