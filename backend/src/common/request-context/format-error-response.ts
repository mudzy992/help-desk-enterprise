import { HttpException, HttpStatus } from '@nestjs/common';
import { isDatabaseSaturationError } from './is-database-saturation-error';

export type StandardErrorResponse = {
  readonly code: string;
  readonly message: string;
  readonly details: Record<string, unknown>;
  readonly requestId: string;
};

const fallbackCodes: Partial<Record<number, string>> = {
  [HttpStatus.BAD_REQUEST]: 'VALIDATION',
  [HttpStatus.UNAUTHORIZED]: 'INVALID_CREDENTIALS',
  [HttpStatus.FORBIDDEN]: 'FORBIDDEN',
  [HttpStatus.NOT_FOUND]: 'NOT_FOUND',
  [HttpStatus.CONFLICT]: 'CONFLICT',
  [HttpStatus.UNPROCESSABLE_ENTITY]: 'VALIDATION',
  [HttpStatus.SERVICE_UNAVAILABLE]: 'SERVICE_UNAVAILABLE',
};

export function resolveExceptionHttpStatus(exception: unknown): number {
  if (exception instanceof HttpException) {
    return exception.getStatus();
  }
  if (isDatabaseSaturationError(exception)) {
    return HttpStatus.SERVICE_UNAVAILABLE;
  }
  if (isPrismaForeignKeyConstraintError(exception)) {
    return HttpStatus.CONFLICT;
  }
  const bodyError = readBodyParserError(exception);
  if (bodyError !== null) return bodyError.status;
  return HttpStatus.INTERNAL_SERVER_ERROR;
}

export function toStandardErrorResponse(
  exception: unknown,
  requestId: string,
): StandardErrorResponse {
  if (!(exception instanceof HttpException)) {
    if (isDatabaseSaturationError(exception)) {
      return {
        code: 'DATABASE_BUSY',
        message: 'The service is temporarily overloaded, retry shortly',
        details: {},
        requestId,
      };
    }
    if (isPrismaForeignKeyConstraintError(exception)) {
      return {
        code: 'RESOURCE_IN_USE',
        message: 'The resource is still referenced and cannot be deleted',
        details: {},
        requestId,
      };
    }
    const bodyError = readBodyParserError(exception);
    if (bodyError !== null) {
      return { code: bodyError.code, message: bodyError.message, details: {}, requestId };
    }
    return {
      code: 'INTERNAL_ERROR',
      message: 'Internal server error',
      details: {},
      requestId,
    };
  }
  return fromHttpException(exception, requestId);
}

function fromHttpException(
  exception: HttpException,
  requestId: string,
): StandardErrorResponse {
  const status = exception.getStatus();
  const raw = exception.getResponse();
  if (typeof raw === 'string') {
    return {
      code: fallbackCodes[status] ?? 'INTERNAL_ERROR',
      message: raw,
      details: {},
      requestId,
    };
  }
  if (typeof raw !== 'object' || raw === null) {
    return {
      code: fallbackCodes[status] ?? 'INTERNAL_ERROR',
      message: exception.message,
      details: {},
      requestId,
    };
  }
  return fromResponseRecord(raw as Record<string, unknown>, status, requestId);
}

function fromResponseRecord(
  record: Record<string, unknown>,
  status: number,
  requestId: string,
): StandardErrorResponse {
  const messages = Array.isArray(record.message)
    ? record.message.filter((item): item is string => typeof item === 'string')
    : undefined;
  return {
    code:
      typeof record.code === 'string' && record.code.trim().length > 0
        ? record.code
        : (fallbackCodes[status] ?? 'INTERNAL_ERROR'),
    message:
      typeof record.message === 'string'
        ? record.message
        : messages !== undefined
          ? 'Validation failed'
          : 'Request failed',
    details: buildDetails(record, messages),
    requestId,
  };
}

/**
 * Nightly E2E run 44999494543 (2026-11-22): `POST /config-versions/:id/rollback`
 * answered `CONFIG_VALIDATION_FAILED` with `details: {}`, because the validation
 * issues travel as an **array** (`ConfigVersioningError.details`,
 * `NotificationPreferencesError.details`) and a bare array used to be dropped here.
 * The client therefore got a code and no reason at all, which is precisely the case
 * where the reason is the whole answer. A list payload is surfaced under
 * `details.issues`; a record payload keeps its own keys.
 */
function buildDetails(
  record: Record<string, unknown>,
  messages: string[] | undefined,
): Record<string, unknown> {
  const raw = record.details;
  const details: Record<string, unknown> = Array.isArray(raw)
    ? { issues: raw }
    : typeof raw === 'object' && raw !== null
      ? { ...(raw as Record<string, unknown>) }
      : {};
  if (messages !== undefined) {
    details.messages = messages;
  }
  // Daily CI run 47628140588 (2026-12-06): `09-config-ops` got
  // `409 CONFIG_SNAPSHOT_CORRUPTED` with `details: {}` — no version, no hashes, no
  // byte counts — so the one incident where the reason *is* the whole answer was
  // undiagnosable from the client. The structured explanation already existed:
  // `ConfigVersioningError.context` (W3.27) carries it, but this envelope mapped
  // only `code`, `message` and `details`, so every `context` was silently dropped.
  // `details` is a free-form record, so the explanation travels under
  // `details.context` — additive, no existing key is overwritten, and a client that
  // only knows `code`/`message` is unaffected.
  const context = record.context;
  if (typeof context === 'object' && context !== null && !Array.isArray(context)) {
    const contextRecord = context as Record<string, unknown>;
    if (Object.keys(contextRecord).length > 0 && details.context === undefined) {
      details.context = { ...contextRecord };
    }
  }
  return details;
}

/**
 * body-parser rejects requests before any controller runs and throws plain
 * http-errors objects (`type`, `status`), not HttpExceptions. Without this
 * they surfaced as 500 INTERNAL_ERROR (Paket 4.1: a large logo upload).
 */
function isPrismaForeignKeyConstraintError(exception: unknown): boolean {
  return (
    typeof exception === 'object' &&
    exception !== null &&
    'code' in exception &&
    (exception as { readonly code?: unknown }).code === 'P2003'
  );
}

function readBodyParserError(exception: unknown): { status: number; code: string; message: string } | null {
  if (typeof exception !== 'object' || exception === null) return null;
  const { type, status } = exception as { type?: unknown; status?: unknown };
  if (typeof type !== 'string' || typeof status !== 'number') return null;
  if (type === 'entity.too.large') return { status: HttpStatus.PAYLOAD_TOO_LARGE, code: 'PAYLOAD_TOO_LARGE', message: 'Request body is too large' };
  if (type === 'entity.parse.failed') return { status: HttpStatus.BAD_REQUEST, code: 'INVALID_JSON', message: 'Request body is not valid JSON' };
  if (status >= 400 && status < 500) return { status, code: 'INVALID_REQUEST_BODY', message: 'Request body was rejected' };
  return null;
}
