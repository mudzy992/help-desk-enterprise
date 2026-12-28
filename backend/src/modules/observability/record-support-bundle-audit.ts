import { PrismaService } from '../../common/prisma/prisma.service';
import { recordAuditEntry } from '../audit-log/record-audit-entry';
import {
  auditLogActions,
  auditLogEntityTypes,
} from '../audit-log/audit-log.constants';
import type { JsonValue } from '../change-log/change-log.types';
import type { SupportBundleExportScope } from './support-bundle-export-policy';

export async function recordSupportBundleAudit(
  prisma: PrismaService,
  input: {
    readonly actorUserId: string;
    /** HTTP request correlation id; it is never written into bundle contents. */
    readonly requestId: string;
    /** Immutable request id from the approval store; used as the audit entity id. */
    readonly exportRequestId?: string;
    readonly parts: readonly string[];
    readonly scope?: readonly SupportBundleExportScope[];
  },
): Promise<void> {
  await recordAuditEntry(prisma, {
    action: auditLogActions.supportBundleExport,
    entityType: auditLogEntityTypes.supportBundle,
    entityId: input.exportRequestId ?? input.requestId,
    metadata: {
      parts: [...input.parts],
      ...(input.scope === undefined ? {} : { scope: [...input.scope] }),
    } as JsonValue,
    actorUserId: input.actorUserId,
    requestId: input.requestId,
  });
}
