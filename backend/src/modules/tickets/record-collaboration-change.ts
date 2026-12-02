import { PrismaService } from '../../common/prisma/prisma.service';
import { createChangeLogCommand } from '../change-log/change-log-command';
import {
  changeLogActions,
  changeLogEntityTypes,
} from '../change-log/change-log.constants';
import type {
  ChangeLogAction,
  JsonValue,
} from '../change-log/change-log.types';
import { recordChangeLog } from '../change-log/record-change-log';
import { withChangeLog } from '../change-log/change-log-transaction';

export async function recordCollaborationChange(
  prisma: PrismaService,
  input: {
    readonly entityType: string;
    readonly entityId: string;
    readonly action: ChangeLogAction;
    readonly reason: string;
    readonly before: JsonValue;
    readonly after: JsonValue;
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
        before: input.before,
        after: input.after,
        actorUserId: input.actorUserId,
      }),
    );
  });
}

export { changeLogActions, changeLogEntityTypes };
