import { buildPersistedChangeLogDiff } from './build-persisted-change-log-diff';
import { assertChangeLogDiffBudget } from './change-log-diff-budget';
import { resolveChangeLogCorrelation } from './change-log-correlation';
import { ChangeLogError } from './change-log.error';
import { changeLogErrorCodes } from './change-log.constants';
import type { JsonValue, RecordChangeLogInput } from './change-log.types';
import { appendChangeLogChainEntry } from './append-change-log-chain-entry';
import { readChangeLogActorSnapshot } from './change-log-actor';
import { assertChangeLogInvariants } from './change-log-invariants';
import { redactChangeLogDiff } from './change-log-redaction';
import {
  asChangeLogTransaction,
  type ChangeLogTransaction,
} from './change-log-transaction';

/**
 * W3.58 (`BA-settings-08`): what a caller gets back. The id is the only thing the
 * recorder promises — the row itself is the audit trail, and a caller that needs
 * more can read it.
 */
export type RecordedChangeLog = { readonly id: string };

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
): Promise<RecordedChangeLog> {
  /*
    W3.80 (`BA-clog-16`): the same budget, applied to the **payload** and applied
    first — before redaction walks it, before the chain hash reads it and before
    anything is written. `buildChangeLogDiff` already guarded the two snapshots it
    was given; this covers a caller that assembled a diff by hand and every value
    that only exists in the assembled payload.
  */
  assertChangeLogDiffBudget({ values: [{ label: 'diff', value: input.diff }] });
  // W3.20 (`BA-clog-04`): redaction happens before validation and persistence, so
  // no caller can leave a secret-shaped value in `before`, `after` or `changes`.
  const command = assertChangeLogInvariants({
    ...input,
    diff: redactChangeLogDiff(input.diff).diff,
  });
  const prisma = asChangeLogTransaction(transaction);
  const diff = buildPersistedChangeLogDiff(command.diff);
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
  /*
    W3.78 (`BA-clog-14`): which request wrote this, what caused it, and (when the
    caller named one) which idempotent operation it is. Read before the link is
    built because the hash commits to it.
  */
  const correlation = resolveChangeLogCorrelation({
    requestId: command.requestId,
    causationId: command.causationId,
    idempotencyKey: command.idempotencyKey,
  });
  const chain = await appendChangeLogChainEntry(prisma, {
    entityType: command.entityType,
    entityId: command.entityId,
    reason: command.reason,
    diff: diff as unknown as JsonValue,
    actorUserId: command.actorUserId,
    actor,
    correlation,
  });
  try {
    /*
      W3.58 (`BA-settings-08`): the id of the row is returned, so a change that
      causes further rows (a dependency reset) can name it as their `causationId`.
      The link points at a *row*, not at an entity: "these three entries are the
      children of that one" is then a fact in the table, not a timestamp guess.
    */
    const created = await prisma.changeLog.create({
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
        ...correlation,
      } as Record<string, unknown>,
    });
    return { id: (created as { readonly id: string }).id };
  } catch (error) {
    /*
      W3.78: a second row for the same (entityType, idempotencyKey) is refused by
      the database, not by this function — the check is the index. Translating it
      here keeps the cause named ("this operation was already recorded") instead of
      surfacing a driver-specific conflict to the caller.
    */
    if (correlation.idempotencyKey !== null && isIdempotencyConflict(error)) {
      throw new ChangeLogError(
        changeLogErrorCodes.idempotencyReplay,
        `the change log already recorded the idempotent operation ${correlation.idempotencyKey} for ${command.entityType}`,
      );
    }
    throw error;
  }
}

/** Prisma reports a unique violation as `P2002`; the driver, as `23505`. */
function isIdempotencyConflict(error: unknown): boolean {
  const code = (error as { readonly code?: unknown } | null)?.code;
  return code === 'P2002' || code === '23505';
}

