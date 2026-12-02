import type { Prisma } from '../../generated/prisma/client';
import { createChangeLogCommand } from '../change-log/change-log-command';
import {
  changeLogActions,
  changeLogEntityTypes,
} from '../change-log/change-log.constants';
import type { JsonValue } from '../change-log/change-log.types';
import { recordChangeLog } from '../change-log/record-change-log';
import type { ConfigSnapshot } from './config-versioning.types';
import { withChangeLog } from '../change-log/change-log-transaction';

export async function recordConfigVersionChange(
  transaction: Prisma.TransactionClient,
  input: {
    readonly entityId: string;
    readonly reason: string;
    readonly actorUserId: string | null;
    readonly action: 'create' | 'update';
    readonly before: ConfigSnapshot | Record<string, never>;
    readonly after: ConfigSnapshot;
  },
): Promise<void> {
  await withChangeLog(transaction, async (configTransaction) => {
    await recordChangeLog(
      configTransaction,
      createChangeLogCommand({
        entityType: changeLogEntityTypes.configVersion,
        entityId: input.entityId,
        action:
          input.action === 'create'
            ? changeLogActions.create
            : changeLogActions.update,
        reason: input.reason,
        before: input.before as JsonValue,
        after: input.after as JsonValue,
        actorUserId: input.actorUserId,
      }),
    );
  });
}
