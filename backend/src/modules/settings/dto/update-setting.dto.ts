import {
  IsBoolean,
  IsDefined,
  IsInt,
  IsOptional,
  IsString,
  MaxLength,
  Min,
  MinLength,
} from 'class-validator';
import { maximumChangeReasonLength } from '../../change-log/change-log.constants';
import type { SettingValue } from '../settings.types';

export class UpdateSettingDto {
  @IsString()
  @MinLength(1)
  key!: string;

  @IsDefined()
  value!: SettingValue;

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
}
