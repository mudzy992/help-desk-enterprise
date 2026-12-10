import {
  BadRequestException,
  ConflictException,
  ForbiddenException,
  HttpException,
  NotFoundException,
} from '@nestjs/common';
import { SettingsError, settingsErrorCodes } from './settings.error';

export function mapSettingsError(error: unknown): HttpException {
  if (!(error instanceof SettingsError)) {
    throw error;
  }
  const body = {
    code: error.code ?? 'SETTINGS_ERROR',
    message: error.message,
    // Paket 5.3.3 (D6): the dependency gate reports exactly which parents are
    // missing so the screen can link to them instead of only apologising.
    ...(error.details === undefined ? {} : { details: error.details }),
  };
  if (error.message.startsWith('Unknown setting key:')) {
    return new NotFoundException({
      code: 'UNKNOWN_SETTING',
      message: error.message,
    });
  }
  if (error.code === settingsErrorCodes.reasonRequired) {
    return new BadRequestException(body);
  }
  if (error.code === settingsErrorCodes.dependencyUnmet) {
    return new BadRequestException(body);
  }
  // W3.26: the write lost a race and wrote nothing; 409 tells the client to
  // re-read and retry, and 400 would tell it that its input was wrong.
  if (error.code === settingsErrorCodes.configStale) {
    return new ConflictException(body);
  }
  // W3.55: 403, not 400 — the value may be perfectly valid; this client may just
  // not write a key the install workflow owns.
  if (error.code === settingsErrorCodes.readOnly) {
    return new ForbiddenException(body);
  }
  return new BadRequestException(body);
}
