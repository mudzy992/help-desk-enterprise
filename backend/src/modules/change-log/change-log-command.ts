import { buildChangeLogDiff } from './build-change-log-diff';
import { assertChangeLogInvariants } from './change-log-invariants';
import type {
  ChangeLogAction,
  JsonValue,
  RecordChangeLogInput,
} from './change-log.types';

export type ChangeLogCommandInput = {
  readonly entityType: string;
  readonly entityId: string;
  readonly action: ChangeLogAction;
  readonly reason: string;
  readonly before: JsonValue;
  readonly after: JsonValue;
  readonly actorUserId: string | null;
  readonly scopeOriginUnitId?: string;
  readonly scopeServiceId?: string;
};

/**
 * W3.19 (`BA-clog-03`): one typed factory instead of a loose object that carries
 * the subject twice.
 *
 * The caller used to build the diff itself and pass `entityType`/`entityId`
 * separately from `diff.resourceType`/`diff.resourceId` — two places for the same
 * fact, which is exactly how a row ends up describing another resource. Here the
 * diff is derived from the subject, the reason is normalised, and the result is
 * validated before it can reach `recordChangeLog`.
 */
export function createChangeLogCommand(
  input: ChangeLogCommandInput,
): RecordChangeLogInput {
  return assertChangeLogInvariants({
    entityType: input.entityType,
    entityId: input.entityId,
    reason: input.reason,
    actorUserId: input.actorUserId,
    diff: buildChangeLogDiff({
      action: input.action,
      resourceType: input.entityType,
      resourceId: input.entityId,
      before: input.before,
      after: input.after,
    }),
    ...(input.scopeOriginUnitId === undefined
      ? {}
      : { scopeOriginUnitId: input.scopeOriginUnitId }),
    ...(input.scopeServiceId === undefined
      ? {}
      : { scopeServiceId: input.scopeServiceId }),
  });
}
