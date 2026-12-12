import {
  IsBoolean,
  IsIn,
  IsInt,
  IsOptional,
  IsString,
  MaxLength,
  Min,
  MinLength,
} from 'class-validator';
import { maximumChangeReasonLength } from '../../change-log/change-log.constants';
import { settingsKeyMaxLength } from '../settings-value-budget';
import type { SettingValue } from '../settings.types';

export class UpdateSettingDto {
  @IsString()
  @MinLength(1)
  // W3.89 (`BA-settings-10`): the key budget is enforced here as well as centrally,
  // so an oversized key fails as a plain validation 400 before a service is even
  // constructed.
  @MaxLength(settingsKeyMaxLength)
  key!: string;

  /**
   * W3.56 (`BA-settings-06`): `replace` (default) needs the value, `clear` and
   * `unchanged` forbid it. The pairing is checked in the service, because a
   * cross-field rule read better next to the command that uses it.
   */
  @IsOptional()
  @IsIn(['replace', 'clear', 'unchanged'])
  action?: 'replace' | 'clear' | 'unchanged';

  @IsOptional()
  value?: SettingValue;

  @IsString()
  @MinLength(1)
  @MaxLength(maximumChangeReasonLength)
  reason!: string;

  /** Paket 5.3.3 (D7): same confirmation as the batch route, one key at a time. */
  @IsOptional()
  @IsBoolean()
  resetDependents?: boolean;

  /**
   * W3.26 (`BA-settings-03`): the settings revision this screen was showing.
   * When another writer got there first the save is refused with 409
   * `CONFIG_STALE` instead of overwriting a configuration nobody looked at.
   */
  @IsOptional()
  @IsInt()
  @Min(0)
  expectedRevision?: number;

  /**
   * W3.59 (`BA-settings-09`): the token `GET /settings/dependents` handed to the
   * confirmation modal. Sending it back makes the save conditional on the plan the
   * administrator actually saw: if another writer changed it in between, the save
   * is refused with 409 `SETTINGS_PREVIEW_STALE` instead of executing a different
   * reset plan. Requires `resetDependents: true`.
   */
  @IsOptional()
  @IsString()
  @MaxLength(2048)
  previewToken?: string;
}
