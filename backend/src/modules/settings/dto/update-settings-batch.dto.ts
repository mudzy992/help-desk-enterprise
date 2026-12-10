import { Type } from 'class-transformer';
import {
  ArrayMaxSize,
  ArrayMinSize,
  IsArray,
  IsBoolean,
  IsIn,
  IsInt,
  IsOptional,
  IsString,
  MaxLength,
  Min,
  MinLength,
  ValidateNested,
} from 'class-validator';
import { maximumChangeReasonLength } from '../../change-log/change-log.constants';
import type { SettingValue } from '../settings.types';

export class SettingsBatchEntryDto {
  @IsString()
  @MinLength(1)
  key!: string;

  /** W3.56: `replace` (default) / `clear` / `unchanged`, see `UpdateSettingDto`. */
  @IsOptional()
  @IsIn(['replace', 'clear', 'unchanged'])
  action?: 'replace' | 'clear' | 'unchanged';

  @IsOptional()
  value?: SettingValue;
}

/** Paket 4.1: several keys under one reason, saved all-or-nothing. */
export class UpdateSettingsBatchDto {
  @IsArray()
  @ArrayMinSize(1)
  @ArrayMaxSize(50)
  @ValidateNested({ each: true })
  @Type(() => SettingsBatchEntryDto)
  entries!: SettingsBatchEntryDto[];

  @IsString()
  @MinLength(1)
  @MaxLength(maximumChangeReasonLength)
  reason!: string;

  /**
   * Paket 5.3.3 (D7): the caller has shown the list of dependent keys and the
   * administrator confirmed. Without it a write that would strand an active
   * dependent is rejected with `SETTING_DEPENDENCY_UNMET`.
   */
  @IsOptional()
  @IsBoolean()
  resetDependents?: boolean;

  /**
   * W3.26 (`BA-settings-03`): same optimistic check as the single-key route.
   * The paired parent/dependent saves of the audit's scenario both carry the
   * revision they read, so exactly one of them commits.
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
