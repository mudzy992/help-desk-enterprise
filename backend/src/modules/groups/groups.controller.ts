import { AdminConfigDomains } from '../../common/admin-realtime/admin-config-domain.decorator';
import { markAdminConfigRequestUnchanged } from '../../common/admin-realtime/admin-config-request-outcome';
import {
  Body,
  Controller,
  Delete,
  Get,
  HttpCode,
  Param,
  Patch,
  Post,
  Query,
  Req,
  UseGuards,
  UsePipes,
  ValidationPipe,
} from '@nestjs/common';
import { readRequestIdHeader } from '../../common/request-context/read-request-id-header';
import type { AuthenticatedHttpRequest } from '../authentication/authenticated-request';
import { readAuthenticatedPrincipal } from '../authentication/authenticated-request';
import { SessionAuthenticationGuard } from '../authentication/session-authentication.guard';
import {
  authorizationRoleKeys,
  permissionKeys,
} from '../authorization/authorization.constants';
import { AuditPermissions } from '../authorization/audit-permissions.decorator';
import { RequireOrganizationalUnitScope } from '../authorization/require-organizational-unit-scope.decorator';
import { RequirePermissions } from '../authorization/require-permissions.decorator';
import { RequireRoles } from '../authorization/require-roles.decorator';
import { RoleGuard } from '../authorization/role.guard';
import { CreateGroupDto } from './dto/create-group.dto';
import { ListGroupMembersQueryDto } from './dto/list-group-members-query.dto';
import { ListGroupsQueryDto } from './dto/list-groups-query.dto';
import { UpdateGroupDto } from './dto/update-group.dto';
import type { GroupDeleteImpact } from './group-delete.types';
import { GroupsService } from './groups.service';
import type { GroupListPage, GroupMemberListPage, GroupResponse } from './groups.types';

@AdminConfigDomains('groups')
@Controller('groups')
@UseGuards(SessionAuthenticationGuard, RoleGuard)
@RequireRoles(authorizationRoleKeys.admin)
@UsePipes(
  new ValidationPipe({
    whitelist: true,
    forbidNonWhitelisted: true,
    transform: true,
  }),
)
export class GroupsController {
  constructor(private readonly groupsService: GroupsService) {}

  /**
   * W2.61 (`BA-groups-09`): one page, scoped in SQL, with the true total.
   * `hasMore`/`nextCursor` are the only way to read past it.
   */
  @Get()
  @AuditPermissions(permissionKeys.groupManage)
  list(
    @Query() query: ListGroupsQueryDto,
    @Req() request: AuthenticatedHttpRequest,
  ): Promise<GroupListPage> {
    const principal = readAuthenticatedPrincipal(request);
    return this.groupsService.listAccessible(query, principal?.subjectId ?? '');
  }

  @Post()
  @RequirePermissions(permissionKeys.groupManage)
  @RequireOrganizationalUnitScope({ field: 'organizationalUnitId' })
  create(
    @Body() body: CreateGroupDto,
    @Req() request: AuthenticatedHttpRequest,
  ): Promise<GroupResponse> {
    return this.groupsService.create(body, readAuditContext(request));
  }

  @Get(':groupId')
  @RequirePermissions(permissionKeys.groupManage)
  @RequireOrganizationalUnitScope({ field: 'groupId', resource: 'group' })
  getById(@Param('groupId') groupId: string): Promise<GroupResponse> {
    return this.groupsService.getById(groupId);
  }

  /**
   * W2.61 (`BA-groups-09`): the detail carries only a bounded preview of its
   * members; this is the paginated read for the rest.
   */
  @Get(':groupId/members')
  @RequirePermissions(permissionKeys.groupManage)
  @RequireOrganizationalUnitScope({ field: 'groupId', resource: 'group' })
  listMembers(
    @Param('groupId') groupId: string,
    @Query() query: ListGroupMembersQueryDto,
  ): Promise<GroupMemberListPage> {
    return this.groupsService.listMembers(groupId, query);
  }

  /**
   * W2.62 (`BA-groups-10`): an identical PATCH writes nothing — no `updatedAt`
   * bump, no audit row, no `admin.config.updated` — and still answers with the
   * current group, so the client cannot tell success from success-with-no-change
   * on the wire unless it compares the timestamps itself.
   */
  @Patch(':groupId')
  @RequirePermissions(permissionKeys.groupManage)
  @RequireOrganizationalUnitScope({ field: 'groupId', resource: 'group' })
  async update(
    @Param('groupId') groupId: string,
    @Body() body: UpdateGroupDto,
    @Req() request: AuthenticatedHttpRequest,
  ): Promise<GroupResponse> {
    const outcome = await this.groupsService.update(groupId, body, readAuditContext(request));
    if (!outcome.changed) {
      markAdminConfigRequestUnchanged(request, ['groups']);
    }
    return outcome.row;
  }

  /**
   * W2.12 (`BA-groups-01`): what a delete would block, detach and cascade. Same
   * inventory as the delete guard, so the dialog can explain a 409 before it
   * happens.
   */
  @Get(':groupId/delete-impact')
  @RequirePermissions(permissionKeys.groupManage)
  @RequireOrganizationalUnitScope({ field: 'groupId', resource: 'group' })
  deleteImpact(@Param('groupId') groupId: string): Promise<GroupDeleteImpact> {
    return this.groupsService.deleteImpact(groupId);
  }

  @Delete(':groupId')
  @HttpCode(204)
  @RequirePermissions(permissionKeys.groupManage)
  @RequireOrganizationalUnitScope({ field: 'groupId', resource: 'group' })
  async delete(
    @Param('groupId') groupId: string,
    @Req() request: AuthenticatedHttpRequest,
  ): Promise<void> {
    await this.groupsService.delete(groupId, readAuditContext(request));
  }

  @Post(':groupId/members/:userId')
  @RequirePermissions(permissionKeys.groupManage)
  @RequireOrganizationalUnitScope({ field: 'groupId', resource: 'group' })
  addMember(
    @Param('groupId') groupId: string,
    @Param('userId') userId: string,
    @Req() request: AuthenticatedHttpRequest,
  ): Promise<GroupResponse> {
    return this.groupsService.addMember(groupId, userId, readAuditContext(request));
  }

  @Delete(':groupId/members/:userId')
  @RequirePermissions(permissionKeys.groupManage)
  @RequireOrganizationalUnitScope({ field: 'groupId', resource: 'group' })
  removeMember(
    @Param('groupId') groupId: string,
    @Param('userId') userId: string,
    @Req() request: AuthenticatedHttpRequest,
  ): Promise<GroupResponse> {
    return this.groupsService.removeMember(groupId, userId, readAuditContext(request));
  }
}

function readAuditContext(request: AuthenticatedHttpRequest) {
  return {
    actorUserId: readAuthenticatedPrincipal(request)?.subjectId ?? null,
    requestId: readRequestIdHeader(request.headers),
  };
}
