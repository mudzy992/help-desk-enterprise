import {
  IsBoolean,
  IsEnum,
  IsInt,
  IsOptional,
  IsString,
  Max,
  MaxLength,
  Min,
  MinLength,
} from 'class-validator';
import { Type } from 'class-transformer';
import { ConfigVersionStatus } from '../../../generated/prisma/enums';
import { maximumChangeReasonLength } from '../../change-log/change-log.constants';

export class CreateConfigVersionDto {
  @IsOptional()
  @IsString()
  @MaxLength(4000)
  releaseNotes?: string;
}

export class ConfigVersionReasonDto {
  /**
   * W3.30 (`BA-config-versioning-03`): the explicit break-glass acknowledgment. It
   * is only honoured when the installation set `blockActivationOnError = false` and
   * the caller is a SUPER_ADMIN; otherwise activation answers 409 with the issues.
   */
  @IsOptional()
  @IsBoolean()
  acknowledgeValidationErrors?: boolean;

  @IsString()
  @MinLength(1)
  @MaxLength(maximumChangeReasonLength)
  reason!: string;
}

export class RollbackConfigVersionDto extends ConfigVersionReasonDto {
  @IsOptional()
  @IsString()
  @MinLength(1)
  targetVersionId?: string;
}

/**
 * W3.67 (`BA-config-versioning-15`): the list is a page now.
 *
 * `cursor` is the version number to continue below (the API returns it as
 * `nextCursor`); `limit` is clamped again in the service, because a DTO is a promise
 * about the request and the service is a promise about the answer.
 */
export class ListConfigVersionsQueryDto {
  @IsOptional()
  @Type(() => Number)
  @IsInt()
  @Min(1)
  @Max(100)
  limit?: number;

  @IsOptional()
  @IsString()
  @MinLength(1)
  @MaxLength(16)
  cursor?: string;

  @IsOptional()
  @IsEnum(ConfigVersionStatus)
  status?: ConfigVersionStatus;
}

export class DiffConfigVersionQueryDto {
  @IsString()
  @MinLength(1)
  againstId!: string;
}

/** Paket 2.9 (K4). Query strings arrive as text; only "true" enables. */
export class ExportConfigPackageQueryDto {
  @IsOptional()
  @IsString()
  includeEnvironmentBound?: string;
}

/** Multipart text fields that accompany the uploaded package file. */
export class ImportConfigPackageDto {
  /** JSON object: { "<kind>": { "<natural key>": "<local id>" } }. */
  @IsOptional()
  @IsString()
  @MaxLength(100_000)
  mappings?: string;

  @IsOptional()
  @IsString()
  applyEnvironmentBound?: string;

  @IsOptional()
  @IsString()
  confirmUnsigned?: string;

  @IsOptional()
  @IsString()
  @MaxLength(4000)
  releaseNotes?: string;
}
