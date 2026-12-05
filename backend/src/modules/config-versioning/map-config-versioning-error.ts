import {
  BadRequestException,
  ConflictException,
  ForbiddenException,
  HttpException,
  NotFoundException,
  PayloadTooLargeException,
  ServiceUnavailableException,
} from '@nestjs/common';
import { ChangeLogError } from '../change-log/change-log.error';
import { changeLogErrorCodes } from '../change-log/change-log.constants';
import {
  configVersioningErrorCodes,
  configVersioningErrorMessages,
} from './config-versioning.constants';
import { ConfigVersioningError } from './config-versioning.error';

export function mapConfigVersioningError(error: unknown): HttpException {
  if (
    error instanceof ChangeLogError &&
    error.code === changeLogErrorCodes.reasonRequired
  ) {
    return new BadRequestException({
      code: configVersioningErrorCodes.reasonRequired,
      message: configVersioningErrorMessages.REASON_REQUIRED,
    });
  }
  if (!(error instanceof ConfigVersioningError)) {
    throw error;
  }
  const body = {
    code: error.code,
    message: configVersioningErrorMessages[error.code],
    ...(error.details === undefined ? {} : { details: error.details }),
    // W3.27: a conflict says what it expected, so the screen can reload instead
    // of guessing why the version it was looking at is no longer activatable.
    ...(error.context === undefined ? {} : { context: error.context }),
  };
  if (error.code === configVersioningErrorCodes.notFound) {
    return new NotFoundException(body);
  }
  if (error.code === configVersioningErrorCodes.againstNotFound) {
    return new NotFoundException(body);
  }
  if (error.code === configVersioningErrorCodes.rollbackDisabled) {
    return new ForbiddenException(body);
  }
  // W3.65: the package is not wrong, the state is — it was already imported, it comes
  // from a source this installation does not accept, or it is too old to be trusted.
  if (
    error.code === configVersioningErrorCodes.packageReplayed ||
    error.code === configVersioningErrorCodes.packageSourceNotAllowed ||
    error.code === configVersioningErrorCodes.packageExpired
  ) {
    return new ConflictException(body);
  }
  // W3.65: the ring exists but names no active key — an operator error on this side.
  if (error.code === configVersioningErrorCodes.packageSigningNotConfigured) {
    return new ServiceUnavailableException(body);
  }
  if (
    error.code === configVersioningErrorCodes.alreadyActive ||
    error.code === configVersioningErrorCodes.catalogStateConflict ||
    // W3.28: the live state disagreed with the snapshot, so nothing was promoted.
    error.code === configVersioningErrorCodes.applyParityMismatch ||
    // W3.33: the snapshot carried rows the apply did not write, so nothing changed.
    error.code === configVersioningErrorCodes.applyIncomplete ||
    error.code === configVersioningErrorCodes.stale ||
    // W3.67 (`BA-config-versioning-15`): the row no longer matches its hash, so the
    // state on disk is not the state this application wrote - the same instruction as
    // a conflict: stop, look, do not apply.
    error.code === configVersioningErrorCodes.snapshotCorrupted ||
    // W3.68 (`BA-config-versioning-16`): the retention policy emptied this snapshot, so
    // there is nothing left to diff, export, shadow or apply - refuse, do not pretend.
    error.code === configVersioningErrorCodes.snapshotRedacted ||
    // W3.67: the diff is real but larger than one answer may carry.
    error.code === configVersioningErrorCodes.diffTooLarge
  ) {
    return new ConflictException(body);
  }
  // W3.67: an oversized snapshot is a size refusal, not a validation failure - 413 is
  // the status a client and a proxy both understand without reading the body.
  if (error.code === configVersioningErrorCodes.snapshotTooLarge) {
    return new PayloadTooLargeException(body);
  }
  if (error.code === configVersioningErrorCodes.disabled) {
    return new ServiceUnavailableException(body);
  }
  return new BadRequestException(body);
}
