import { Transform } from 'class-transformer';
import { IsInt, IsOptional, IsString, Max, MaxLength, Min, MinLength } from 'class-validator';
import { groupListMaximumTake } from '../groups.constants';

export class ListGroupsQueryDto {
  @IsOptional()
  @IsString()
  @MinLength(1)
  @MaxLength(128)
  organizationalUnitId?: string;

  /*
    W2.61 (`BA-groups-09`): `take` is bounded by the DTO, so a caller cannot ask
    for the whole table through one request even before the service clamps it.
  */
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
