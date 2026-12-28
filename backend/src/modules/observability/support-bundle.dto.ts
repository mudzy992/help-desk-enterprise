import {
  ArrayMaxSize,
  ArrayMinSize,
  ArrayUnique,
  IsArray,
  IsIn,
  IsString,
  Matches,
  MaxLength,
  MinLength,
} from 'class-validator';
import { supportBundleExportScopes } from './support-bundle-export-policy';

const allowedScopes = [...supportBundleExportScopes];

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
}

export class ApproveSupportBundleExportDto {
  /** Must exactly match the immutable scope shown to the approver. */
  @IsArray()
  @ArrayMinSize(1)
  @ArrayMaxSize(supportBundleExportScopes.length)
  @ArrayUnique()
  @IsIn(allowedScopes, { each: true })
  scope!: string[];
}
