import {
  BadRequestException,
  ForbiddenException,
  GatewayTimeoutException,
  HttpException,
  HttpStatus,
  PayloadTooLargeException,
  ServiceUnavailableException,
} from '@nestjs/common';
import {
  observabilityErrorCodes,
  observabilityErrorMessages,
} from './observability.constants';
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
  if (error.code === observabilityErrorCodes.forbidden) {
    return new ForbiddenException(body);
  }
  if (
    error.code === observabilityErrorCodes.disabled ||
    error.code === observabilityErrorCodes.busy ||
    error.code === observabilityErrorCodes.admissionUnavailable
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
