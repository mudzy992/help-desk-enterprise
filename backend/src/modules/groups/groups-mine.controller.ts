import { Controller, Get, Query, Req, UseGuards, UsePipes, ValidationPipe } from '@nestjs/common';
import type { AuthenticatedHttpRequest } from '../authentication/authenticated-request';
import { readAuthenticatedPrincipal } from '../authentication/authenticated-request';
import { authorizationRoleKeys } from '../authorization/authorization.constants';
import { RequireRoles } from '../authorization/require-roles.decorator';
import { RoleGuard } from '../authorization/role.guard';
import { SessionAuthenticationGuard } from '../authentication/session-authentication.guard';
import { ListMyGroupsQueryDto } from './dto/list-my-groups-query.dto';
import { GroupsService } from './groups.service';
import type { MyGroupListPage } from './groups.types';
import { GroupsError } from './groups.error';
import { mapGroupsError } from './map-groups-error';

/**
 * Registered ahead of `GroupsController` (see `groups.module.ts`): that
 * controller's base path is `groups` with `@RequireRoles(admin)`, so without
 * a fixed registration order `GET /groups/mine` would either 404 under
 * `:groupId` or inherit the admin-only role.
 */
@Controller('groups/mine')
@UseGuards(SessionAuthenticationGuard, RoleGuard)
@RequireRoles(
  authorizationRoleKeys.user,
  authorizationRoleKeys.agent,
  authorizationRoleKeys.admin,
  authorizationRoleKeys.superAdmin,
)
@UsePipes(
  new ValidationPipe({
    whitelist: true,
    forbidNonWhitelisted: true,
    transform: true,
  }),
)
export class GroupsMineController {
  constructor(private readonly groupsService: GroupsService) {}

  /**
   * W2.61 (`BA-groups-09`): `scope=membership` (default) answers the literal
   * question; `scope=all` is the SuperAdmin widening, now requested explicitly,
   * and refused for every other caller. The answer is a page.
   */
  @Get()
  list(
    @Query() query: ListMyGroupsQueryDto,
    @Req() request: AuthenticatedHttpRequest,
  ): Promise<MyGroupListPage> {
    const actorUserId = readAuthenticatedPrincipal(request)?.subjectId ?? '';
    if (actorUserId.length === 0) {
      throw mapGroupsError(new GroupsError('FORBIDDEN'));
    }
    return this.groupsService.listMine(actorUserId, query);
  }
}
