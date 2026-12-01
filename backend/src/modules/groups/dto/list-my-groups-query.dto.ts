import { Transform } from 'class-transformer';
import { IsIn, IsInt, IsOptional, IsString, Max, MaxLength, Min, MinLength } from 'class-validator';
import { groupListMaximumTake } from '../groups.constants';
import type { MyGroupsScope } from '../groups.types';

export class ListMyGroupsQueryDto {
  /**
   * W2.61 (`BA-groups-09`): `/groups/mine` used to return every group for a
   * SuperAdmin without saying so. The widening is now a request parameter, and
   * `all` is refused for everyone else.
   */
  @IsOptional()
  @IsIn(['membership', 'all'])
  scope?: MyGroupsScope;

  @IsOptional()
  @Transform(({ value }) => (value === undefined ? undefined : Number(value)))
  @IsInt()
  @Min(1)
  @Max(groupListMaximumTake)
  take?: number;

  @IsOptional()
  @IsString()
  @MinLength(1)
  @MaxLength(1024)
  cursor?: string;
}
