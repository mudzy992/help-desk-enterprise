import type { PrismaService } from '../../common/prisma/prisma.service';
import { createChangeLogCommand } from '../change-log/change-log-command';
import type {
  ChangeLogAction,
  JsonValue,
} from '../change-log/change-log.types';
import { recordChangeLog } from '../change-log/record-change-log';
import { withChangeLog } from '../change-log/change-log-transaction';

/** A3: every change of a template, playbook or ticket checklist is logged. */
export async function recordTemplatesChange(
  prisma: PrismaService,
  input: {
    readonly entityType: string;
    readonly entityId: string;
    readonly action: ChangeLogAction;
    readonly reason: string;
    readonly before: unknown;
    readonly after: unknown;
    readonly actorUserId: string | null;
  },
): Promise<void> {
  await withChangeLog(prisma, async (transaction) => {
    await recordChangeLog(
      transaction,
      createChangeLogCommand({
        entityType: input.entityType,
        entityId: input.entityId,
        action: input.action,
        reason: input.reason,
        before: toJson(input.before),
        after: toJson(input.after),
        actorUserId: input.actorUserId,
      }),
    );
  });
}

function toJson(value: unknown): JsonValue {
  return value === null || value === undefined
    ? {}
    : (JSON.parse(JSON.stringify(value)) as JsonValue);
}
