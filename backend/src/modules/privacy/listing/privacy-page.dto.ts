import { Type } from 'class-transformer';
import { IsIn, IsInt, IsOptional, IsString, Max, MaxLength, Min } from 'class-validator';

/**
 * W3.54 (`BA-privacy-11`): shared query shape for every paginated privacy
 * register. `limit` is clamped again on the service side, `cursor` is opaque and
 * a malformed one is a 400 (`privacy.invalid_input`), never a silent first page.
 */
export class PrivacyListingQueryDto {
  @IsOptional()
  @IsString()
  @MaxLength(512)
  cursor?: string;

  @IsOptional()
  @Type(() => Number)
  @IsInt()
  @Min(1)
  @Max(200)
  limit?: number;
}

/** Exports and erasures additionally accept a status filter. */
export class PrivacyExportQueryDto extends PrivacyListingQueryDto {
  @IsOptional()
  @IsIn(['QUEUED', 'RUNNING', 'READY', 'FAILED', 'EXPIRED'])
  status?: 'QUEUED' | 'RUNNING' | 'READY' | 'FAILED' | 'EXPIRED';
}

export class PrivacyErasureQueryDto extends PrivacyListingQueryDto {
  @IsOptional()
  @IsIn(['PENDING_APPROVAL', 'QUEUED', 'RUNNING', 'PARTIAL', 'COMPLETED', 'FAILED', 'CANCELLED'])
  status?: 'PENDING_APPROVAL' | 'QUEUED' | 'RUNNING' | 'PARTIAL' | 'COMPLETED' | 'FAILED' | 'CANCELLED';
}
