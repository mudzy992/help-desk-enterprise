import { Transform, Type } from 'class-transformer';
import { IsIn, IsInt, IsOptional, IsString, Max, MaxLength, Min, MinLength } from 'class-validator';
import { retentionCategories, type RetentionCategory } from '../privacy.constants';

const trim = ({ value }: { value: unknown }) => (typeof value === 'string' ? value.trim() : value);

export class RetentionCategoryParamDto {
  @IsIn(retentionCategories)
  category!: RetentionCategory;
}

export class RetentionRunsQueryDto {
  @IsOptional()
  @IsIn(retentionCategories)
  category?: RetentionCategory;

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

export class LegalHoldTargetParamDto {
  @IsIn(['ticket', 'user'])
  target!: 'ticket' | 'user';

  @IsString()
  @MaxLength(40)
  id!: string;
}

export class LegalHoldReasonDto {
  @Transform(trim)
  @IsString()
  @MinLength(10)
  @MaxLength(500)
  reason!: string;
}
