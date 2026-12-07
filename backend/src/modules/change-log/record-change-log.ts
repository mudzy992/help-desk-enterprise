import {
  currentChangeLogDiffVersion,
  type PersistedChangeLogDiff,
} from './change-log-diff-version';
import type { ChangeLogDiffPayload, JsonValue, RecordChangeLogInput } from './change-log.types';
import { appendChangeLogChainEntry } from './append-change-log-chain-entry';
import { readChangeLogActorSnapshot } from './change-log-actor';
import { assertChangeLogInvariants } from './change-log-invariants';
import { redactChangeLogDiff } from './change-log-redaction';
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
  // W3.20 (`BA-clog-04`): redaction happens before validation and persistence, so
  // no caller can leave a secret-shaped value in `before`, `after` or `changes`.
  const command = assertChangeLogInvariants({
    ...input,
    diff: redactChangeLogDiff(input.diff).diff,
  });
  const prisma = asChangeLogTransaction(transaction);
  const diff = toPersistedDiff(command.diff);
  /*
    W3.72 (`BA-clog-08`): the row is a link, not an insert. The head of the
    partition is read under a transaction-scoped advisory lock and the hash covers
    the row about to be written, so a later edit to this row — or to any row before
    it — stops verifying.
  */
  /*
    W3.73 (`BA-clog-09`): the actor is read **now**, in this transaction, and
    written into the row. Reading it later (a join at display time) is what made
    a rename rewrite history, and relying on the foreign key alone is what made a
    deletion erase attribution. A missing account is not an error: the row keeps
    the subject and records that no label was available.
  */
  const actor = await readChangeLogActorSnapshot(prisma, command.actorUserId);
  const chain = await appendChangeLogChainEntry(prisma, {
    entityType: command.entityType,
    entityId: command.entityId,
    reason: command.reason,
    diff: diff as unknown as JsonValue,
    actorUserId: command.actorUserId,
    actor,
  });
  await prisma.changeLog.create({
    data: {
      ...chain,
      entityType: command.entityType,
      entityId: command.entityId,
      reason: command.reason,
      diff,
      actorUserId: command.actorUserId,
      actorType: actor.actorType,
      actorSubject: actor.actorSubject,
      actorLabel: actor.actorLabel,
      scopeOriginUnitId: command.scopeOriginUnitId,
      scopeServiceId: command.scopeServiceId,
    } as Record<string, unknown>,
  });
}

/**
 * W3.75 (`BA-clog-11`): the writer says which shape it wrote.
 *
 * The payload is rebuilt field by field instead of spread, so a key a caller put
 * into `diff` by accident cannot reach the column — the version is the writer's
 * statement, not the caller's. The JSON round-trip stays because it strips the
 * `undefined`s a spread can leak, but it now runs on values this function chose.
 *
 * The version is inside the payload, so it is part of the diff digest that the
 * chain commits to: rewriting a row's version breaks its hash like any other
 * edit.
 */
function toPersistedDiff(diff: ChangeLogDiffPayload): PersistedChangeLogDiff {
  const persisted = {
    version: currentChangeLogDiffVersion,
    action: diff.action,
    resourceType: diff.resourceType,
    resourceId: diff.resourceId,
    before: diff.before,
    after: diff.after,
    changes: diff.changes,
    ...(diff.redactedPaths === undefined ? {} : { redactedPaths: [...diff.redactedPaths] }),
  };
  return JSON.parse(JSON.stringify(persisted)) as PersistedChangeLogDiff;
}
