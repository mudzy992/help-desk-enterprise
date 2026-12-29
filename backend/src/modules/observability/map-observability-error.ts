import {
  BadRequestException,
  ConflictException,
  ForbiddenException,
  GatewayTimeoutException,
  GoneException,
  HttpException,
  HttpStatus,
  NotFoundException,
  PayloadTooLargeException,
  ServiceUnavailableException,
} from '@nestjs/common';
import { observabilityErrorCodes, observabilityErrorMessages } from './observability.constants';
import { ObservabilityError } from './observability.error';

export function mapObservabilityError(error: unknown): HttpException {
  if (!(error instanceof ObservabilityError)) {
    throw error;
  }
  const body = {
    code: error.code,
    message: observabilityErrorMessages[error.code],
    ...(error.retryAfterSeconds === undefined
      ? {}
      : { details: { retryAfterSeconds: error.retryAfterSeconds } }),
  };
  if (
    error.code === observabilityErrorCodes.forbidden ||
    error.code === observabilityErrorCodes.requestNotOwned ||
    error.code === observabilityErrorCodes.approverMustDiffer
  ) {
    return new ForbiddenException(body);
  }
  if (error.code === observabilityErrorCodes.requestNotFound) {
    return new NotFoundException(body);
  }
  if (error.code === observabilityErrorCodes.requestExpired) {
    return new GoneException(body);
  }
  if (
    error.code === observabilityErrorCodes.requestPending ||
    error.code === observabilityErrorCodes.approvalRequired ||
    error.code === observabilityErrorCodes.scopeMismatch ||
    error.code === observabilityErrorCodes.scopeUnavailable ||
    error.code === observabilityErrorCodes.auditSnapshotChanged ||
    error.code === observabilityErrorCodes.requestAlreadyConsumed
  ) {
    return new ConflictException(body);
  }
  if (
    error.code === observabilityErrorCodes.disabled ||
    error.code === observabilityErrorCodes.busy ||
    error.code === observabilityErrorCodes.admissionUnavailable ||
    error.code === observabilityErrorCodes.approvalCapacity ||
    error.code === observabilityErrorCodes.requestStorageUnavailable ||
    error.code === observabilityErrorCodes.auditIntegrityFailed
  ) {
    return new ServiceUnavailableException(body);
  }
  if (error.code === observabilityErrorCodes.rateLimited) {
    return new HttpException(body, HttpStatus.TOO_MANY_REQUESTS);
  }
  if (error.code === observabilityErrorCodes.sizeLimitExceeded) {
    return new PayloadTooLargeException(body);
  }
  if (error.code === observabilityErrorCodes.timedOut) {
    return new GatewayTimeoutException(body);
  }
  return new BadRequestException(body);
}
