import { changeLogErrorCodes, changeLogCorrelationLimits } from './change-log.constants';
import { resolveChangeLogCorrelation } from './change-log-correlation';
import { ChangeLogError } from './change-log.error';
import { runWithRequestId } from '../../common/request-context/request-context.storage';

/*
  W3.78 (`BA-clog-14`): the row says which request wrote it, what caused it and
  (when the caller named one) which idempotent operation it is. These tests pin the
  rules that keep those fields honest — an id that is absent stays absent, and an
  id that is really a payload is refused instead of stored.
*/

function rejectionCode(run: () => unknown): string | null {
  try {
    run();
    return null;
  } catch (error) {
    return (error as { code?: string }).code ?? null;
  }
}

describe('change log correlation (W3.78)', () => {
  it('reads the ambient request id, so a row can be matched to its request', () => {
    const correlation = runWithRequestId('req-123', () => resolveChangeLogCorrelation());
    expect(correlation).toEqual({
      requestId: 'req-123',
      causationId: null,
      idempotencyKey: null,
    });
  });

  it('says null outside a request instead of inventing an id', () => {
    expect(resolveChangeLogCorrelation()).toEqual({
      requestId: null,
      causationId: null,
      idempotencyKey: null,
    });
  });

  it('lets an explicit request id win over the ambient one', () => {
    // A replay tool runs inside its own request; the row must name the request that
    // is being replayed, not the tool's.
    const correlation = runWithRequestId('tool-request', () =>
      resolveChangeLogCorrelation({ requestId: 'original-request' }),
    );
    expect(correlation.requestId).toBe('original-request');
  });

  it('trims, and treats a blank id as absent', () => {
    expect(
      resolveChangeLogCorrelation({ requestId: '  req-1  ', causationId: '   ', idempotencyKey: '' }),
    ).toEqual({ requestId: 'req-1', causationId: null, idempotencyKey: null });
  });

  it('refuses an id that is a payload', () => {
    expect(
      rejectionCode(() =>
        resolveChangeLogCorrelation({
          requestId: 'x'.repeat(changeLogCorrelationLimits.maximumLength + 1),
        }),
      ),
    ).toBe(changeLogErrorCodes.correlationInvalid);
    expect(
      rejectionCode(() => resolveChangeLogCorrelation({ idempotencyKey: 12 as never })),
    ).toBe(changeLogErrorCodes.correlationInvalid);
    // The boundary itself is allowed: a W3C trace id plus a prefix still fits.
    expect(
      resolveChangeLogCorrelation({
        causationId: 'x'.repeat(changeLogCorrelationLimits.maximumLength),
      }).causationId,
    ).toHaveLength(changeLogCorrelationLimits.maximumLength);
  });

  it('throws the module error type, so callers can map it like every other refusal', () => {
    expect(() => resolveChangeLogCorrelation({ requestId: 1 as never })).toThrow(ChangeLogError);
  });
});
