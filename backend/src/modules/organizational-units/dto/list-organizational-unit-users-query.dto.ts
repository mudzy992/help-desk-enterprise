import { Transform } from 'class-transformer';
import { IsInt, IsOptional, IsString, Max, MaxLength, Min, MinLength } from 'class-validator';
import { organizationalUnitLimits } from '../organizational-unit.limits';

/*
  W2.63 (`BA-organizational-units-08`): the page bounds are part of the DTO, so
  a caller cannot ask for the whole unit even before the service clamps it.
*/
export class ListOrganizationalUnitUsersQueryDto {
  @IsOptional()
  @Transform(({ value }) => (value === undefined ? undefined : Number(value)))
  @IsInt()
  @Min(1)
  @Max(organizationalUnitLimits.userListMaximumTake)
  take?: number;

  @IsOptional()
  @IsString()
  @MinLength(1)
  @MaxLength(1024)
  cursor?: string;
}
