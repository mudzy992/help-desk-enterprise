import { Type } from 'class-transformer';
import {
  ArrayMaxSize,
  ArrayMinSize,
  ArrayUnique,
  IsArray,
  IsDefined,
  IsIn,
  IsObject,
  IsString,
  Matches,
  MaxLength,
  MinLength,
  ValidateIf,
  ValidateNested,
} from 'class-validator';
import { auditOpaqueIdPattern } from '../audit-log/audit-log.constants';
import { supportBundleExportScopes } from './support-bundle-export-policy';

const allowedScopes = [...supportBundleExportScopes];
const utcDateOnlyPattern = /^\d{4}-\d{2}-\d{2}$/u;

export class SupportBundleAuditSelectionDto {
  @IsString()
  @Matches(utcDateOnlyPattern)
  fromDate!: string;

  @IsString()
  @Matches(utcDateOnlyPattern)
  throughDate!: string;

  /** Null explicitly requests all OUs, including global audit records. */
  @ValidateIf((_object, value) => value !== null)
  @IsString()
  @MinLength(1)
  @MaxLength(128)
  @Matches(auditOpaqueIdPattern)
  organizationalUnitId!: string | null;
}

export class RequestSupportBundleExportDto {
  @IsString()
  @MinLength(10)
  @MaxLength(500)
  @Matches(/\S/u)
  reason!: string;

  @IsArray()
  @ArrayMinSize(1)
  @ArrayMaxSize(supportBundleExportScopes.length)
  @ArrayUnique()
  @IsIn(allowedScopes, { each: true })
  scope!: string[];

  /** Required only when the requested sections include `audit`. */
  @ValidateIf((request: RequestSupportBundleExportDto) => request.scope?.includes('audit') === true)
  @IsDefined()
  @IsObject()
  @ValidateNested()
  @Type(() => SupportBundleAuditSelectionDto)
  auditSelection?: SupportBundleAuditSelectionDto;
}

export class ApproveSupportBundleExportDto {
  /** Must exactly match the immutable section scope shown to the approver. */
  @IsArray()
  @ArrayMinSize(1)
  @ArrayMaxSize(supportBundleExportScopes.length)
  @ArrayUnique()
  @IsIn(allowedScopes, { each: true })
  scope!: string[];

  /** Must exactly match the date/OU selection shown to the approver. */
  @ValidateIf((request: ApproveSupportBundleExportDto) => request.scope?.includes('audit') === true)
  @IsDefined()
  @IsObject()
  @ValidateNested()
  @Type(() => SupportBundleAuditSelectionDto)
  auditSelection?: SupportBundleAuditSelectionDto;
}
