import type {
  ChangeLogDiffPayload,
  RecordChangeLogInput,
} from './change-log.types';
import {
  asChangeLogTransaction,
  type ChangeLogTransaction,
} from './change-log-transaction';

/**
 * W3.16 (`BA-clog-05`): the parameter is a `ChangeLogTransaction`, not "anything
 * with `.changeLog.create`". The brand only exists inside a transaction, and the
 * runtime check refuses a root client, so the log cannot commit before or after
 * the mutation it describes.
 */
export async function recordChangeLog(
  transaction: ChangeLogTransaction,
  input: RecordChangeLogInput,
): Promise<void> {
  const prisma = asChangeLogTransaction(transaction);
  await prisma.changeLog.create({
    data: {
      entityType: input.entityType,
      entityId: input.entityId,
      reason: input.reason,
      diff: toPersistedDiff(input.diff),
      actorUserId: input.actorUserId,
      scopeOriginUnitId: input.scopeOriginUnitId,
      scopeServiceId: input.scopeServiceId,
    } as Record<string, unknown>,
  });
}

function toPersistedDiff(diff: ChangeLogDiffPayload): ChangeLogDiffPayload {
  return JSON.parse(JSON.stringify(diff)) as ChangeLogDiffPayload;
}
