import { getRequestId } from '../../common/request-context/request-context.storage';
import { changeLogCorrelationLimits, changeLogErrorCodes } from './change-log.constants';
import { ChangeLogError } from './change-log.error';

/**
 * W3.78 (`BA-clog-14`): what connects a row to the thing that caused it.
 *
 * - `requestId` — the HTTP request or job run (`getRequestId()` reads the same
 *   store the access log writes), so a row can be matched to the line that
 *   authorized it;
 * - `causationId` — the row or event that caused this one. A cascade that writes
 *   three subjects' rows names the same cause in all three, which is what makes
 *   "these changes are one operation" a fact instead of a timestamp coincidence;
 * - `idempotencyKey` — the key a retrying caller sent. The unique index on
 *   `(entityType, idempotencyKey)` makes a replay fail instead of doubling the row.
 *
 * All three are optional: a background write with no request and no retry story
 * simply has none, and `null` says that. None of them is a guess — an id that is
 * not there is not invented from a clock.
 */
export type ChangeLogCorrelation = {
  readonly requestId: string | null;
  readonly causationId: string | null;
  readonly idempotencyKey: string | null;
};

export type ChangeLogCorrelationInput = {
  readonly requestId?: string | null;
  readonly causationId?: string | null;
  readonly idempotencyKey?: string | null;
};

export const emptyChangeLogCorrelation: ChangeLogCorrelation = {
  requestId: null,
  causationId: null,
  idempotencyKey: null,
};

/**
 * Reads the correlation of the current call. An explicit `requestId` wins over the
 * ambient one: a replay tool or a test that writes on behalf of a request must be
 * able to say which request, and the ambient store would name the tool's own.
 */
export function resolveChangeLogCorrelation(
  input: ChangeLogCorrelationInput = {},
): ChangeLogCorrelation {
  return {
    requestId: readCorrelationId(input.requestId ?? getRequestId(), 'requestId'),
    causationId: readCorrelationId(input.causationId, 'causationId'),
    idempotencyKey: readCorrelationId(input.idempotencyKey, 'idempotencyKey'),
  };
}

function readCorrelationId(raw: unknown, field: string): string | null {
  if (raw === undefined || raw === null) {
    return null;
  }
  if (typeof raw !== 'string') {
    throw new ChangeLogError(
      changeLogErrorCodes.correlationInvalid,
      `${field} must be a string`,
    );
  }
  const value = raw.trim();
  if (value.length === 0) {
    return null;
  }
  if (value.length > changeLogCorrelationLimits.maximumLength) {
    throw new ChangeLogError(
      changeLogErrorCodes.correlationInvalid,
      `${field} is longer than ${changeLogCorrelationLimits.maximumLength} characters, which is a payload rather than an id`,
    );
  }
  return value;
}
