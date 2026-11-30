import {
  BadRequestException,
  ForbiddenException,
  HttpException,
  NotFoundException,
  ServiceUnavailableException,
} from '@nestjs/common';
import { auditLogErrorCodes, auditLogErrorMessages } from './audit-log.constants';
import { AuditLogError } from './audit-log.error';

export function mapAuditLogError(error: unknown): HttpException {
  if (!(error instanceof AuditLogError)) {
    throw error;
  }
  const body = {
    code: error.code,
    message: auditLogErrorMessages[error.code],
  };
  if (error.code === auditLogErrorCodes.forbidden) {
    return new ForbiddenException(body);
  }
  if (error.code === auditLogErrorCodes.organizationalUnitNotFound) {
    return new NotFoundException(body);
  }
  if (
    error.code === auditLogErrorCodes.exportDisabled ||
    error.code === auditLogErrorCodes.verifyDisabled ||
    // W2.52 (`BA-security-08`): without the signing key a page token cannot be verified, so the
    // journal refuses to hand one out instead of serving an unverifiable page.
    error.code === auditLogErrorCodes.cursorUnavailable
  ) {
    return new ServiceUnavailableException(body);
  }
  return new BadRequestException(body);
}
