import type {
  ChangeLogDiffPayload,
  RecordChangeLogInput,
} from './change-log.types';
import { assertChangeLogInvariants } from './change-log-invariants';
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
/**
 * W3.19 (`BA-clog-03`): the row is validated before it is written. A blank
 * reason, an unknown action, a subject that disagrees with the diff's resource,
 * an entry that does not match its operation, or an action with no state on the
 * side it talks about is refused here — not discovered later by a reader.
 */
export async function recordChangeLog(
  transaction: ChangeLogTransaction,
  input: RecordChangeLogInput,
): Promise<void> {
  const command = assertChangeLogInvariants(input);
  const prisma = asChangeLogTransaction(transaction);
  await prisma.changeLog.create({
    data: {
      entityType: command.entityType,
      entityId: command.entityId,
      reason: command.reason,
      diff: toPersistedDiff(command.diff),
      actorUserId: command.actorUserId,
      scopeOriginUnitId: command.scopeOriginUnitId,
      scopeServiceId: command.scopeServiceId,
    } as Record<string, unknown>,
  });
}

function toPersistedDiff(diff: ChangeLogDiffPayload): ChangeLogDiffPayload {
  return JSON.parse(JSON.stringify(diff)) as ChangeLogDiffPayload;
}
