import { BadRequestException, UnprocessableEntityException } from '@nestjs/common';
import { ChangeLogError } from '../change-log/change-log.error';
import { changeLogErrorCodes } from '../change-log/change-log.constants';
import { mapSettingsError } from './map-settings-error';
import { SettingsError, mapChangeLogErrorToSettingsError, settingsErrorCodes } from './settings.error';

/*
  W3.80 (`BA-clog-16`): the change log refuses a diff it cannot record. Two things
  have to survive that refusal on the way to the client:

  - the reason it was refused, because "your value is too large to be audited" is an
    answer an administrator can act on, and "Internal server error" is not;
  - the distinction from `CHANGE_LOG_REASON_REQUIRED`, which is a 400 about what the
    caller left out, not a 422 about what the caller sent.

  The body limit on the API is 512 kB, so a single setting value is the one place a
  client can reach the string/byte budget; that is why this module maps it.
*/
describe('settings mapping of a change-log diff refusal', () => {
  const refusal = (code: string, message: string): ChangeLogError =>
    new ChangeLogError(code as never, message);

  it.each([
    [changeLogErrorCodes.diffNotJson, 'before at settings: a Date is not a JSON value'],
    [
      changeLogErrorCodes.diffBudgetExceeded,
      'after exceeds the change-log diff budget: a 300000-character string at value',
    ],
  ])('carries %s to the caller as 422', (code, message) => {
    let mapped: SettingsError | undefined;
    try {
      mapChangeLogErrorToSettingsError(refusal(code, message));
    } catch (error) {
      mapped = error as SettingsError;
    }
    expect(mapped).toBeInstanceOf(SettingsError);
    expect(mapped?.code).toBe(settingsErrorCodes.changeLogRefused);
    expect(mapped?.message).toBe(message);
    expect(mapped?.details).toEqual({ changeLogCode: code });

    const http = mapSettingsError(mapped);
    expect(http).toBeInstanceOf(UnprocessableEntityException);
    expect(http.getStatus()).toBe(422);
    expect(http.getResponse()).toMatchObject({
      code: settingsErrorCodes.changeLogRefused,
      message,
      details: { changeLogCode: code },
    });
  });

  it('keeps a missing reason a 400, because nothing was too large', () => {
    const reason = refusal(changeLogErrorCodes.reasonRequired, 'reason is required');
    let mapped: SettingsError | undefined;
    try {
      mapChangeLogErrorToSettingsError(reason);
    } catch (error) {
      mapped = error as SettingsError;
    }
    const http = mapSettingsError(mapped);
    expect(http).toBeInstanceOf(BadRequestException);
    expect(http.getResponse()).toMatchObject({
      code: settingsErrorCodes.reasonRequired,
    });
  });

  it('does not claim an error it never understood', () => {
    const other = new Error('connection reset');
    expect(() => mapChangeLogErrorToSettingsError(other)).toThrow(other);
    expect(() => mapSettingsError(other)).toThrow(other);
  });
});
