import { Injectable, Optional } from '@nestjs/common';
import { GroupScopeRealtimeHub } from '../../common/admin-realtime/group-scope-realtime.hub';
import { PrincipalContextInvalidator } from '../../common/principal-context/principal-context-invalidator.service';
import type { CacheInvalidationService } from '../../common/cache-invalidation/cache-invalidation.service';
import { PrismaService } from '../../common/prisma/prisma.service';
import { TransactionalOutboxService } from '../../common/outbox/transactional-outbox.service';
import { AuthorizationContextLoader } from '../authorization/authorization-context.loader';
import { TicketAssignmentConfigurationLoader } from '../tickets/assignment/ticket-assignment-configuration.loader';
import { GroupsError } from './groups.error';
import { addGroupMember } from './add-group-member';
import { createGroup } from './create-group';
import { collectGroupDeleteDependencies } from './collect-group-delete-dependencies';
import type { GroupDeleteImpact } from './group-delete.types';
import { deleteGroup } from './delete-group';
import { loadGroupRecord } from './load-group-record';
import { getGroup } from './get-group';
import { mapGroupsError } from './map-groups-error';
import type { PrincipalInvalidationHook } from '../../common/principal-context/principal-context.types';
import type {
  CreateGroupInput,
  GroupAuditContext,
  GroupListPage,
  GroupMemberListPage,
  GroupResponse,
  ListGroupMembersQuery,
  ListGroupsQuery,
  ListMyGroupsQuery,
  MyGroupListPage,
  UpdateGroupInput,
  UpdateGroupOutcome,
} from './groups.types';
import { listGroupMembers } from './list-group-members';
import { listGroups } from './list-groups';
import { resolveGroupListScope, type GroupListScope } from './resolve-group-list-scope';
import { listMyGroups } from './list-my-groups';
import { removeGroupMember } from './remove-group-member';
import { updateGroup } from './update-group';

const emptyAuditContext: GroupAuditContext = { actorUserId: null, requestId: null };

@Injectable()
export class GroupsService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly authorizationContextLoader: AuthorizationContextLoader,
    private readonly configurationLoader: TicketAssignmentConfigurationLoader,
    @Optional()
    private readonly principalContextInvalidator?: PrincipalContextInvalidator,
    @Optional()
    private readonly groupScopeRealtimeHub?: GroupScopeRealtimeHub,
    /**
     * W2.25 (`BA-groups-02`): the durable intent to drop a removed member from the
     * group room. Optional so unit constructions stay dependency-free; without it the
     * `authzVersion` fence and the 30 s room sweep still hold.
     */
    @Optional()
    private readonly outbox?: TransactionalOutboxService,
    /**
     * W2.43 (`BA-groups-08`): the durable half of membership invalidation. When
     * present, every membership change commits one
     * `cache.invalidate.authz.group-membership` message per affected user with the
     * version it bumped, and `GroupMembershipInvalidationDispatcher` delivers it with
     * retry/dead-letter. Optional only so unit constructions stay small: the
     * dispatcher is a required provider, so production never runs without a
     * delivery path.
     */
    @Optional()
    private readonly cacheInvalidation?: CacheInvalidationService,
  ) {}

  /**
   * W2.25: membership writes bump `authzVersion` inside their own transaction, so
   * this hook must only publish what they committed — a second `invalidateUser`
   * would bump again and widen the very window the commit closed.
   */
  private invalidatePrincipal(): PrincipalInvalidationHook {
    return (userId, committedAuthzVersion) => {
      if (this.principalContextInvalidator === undefined) return Promise.resolve(null);
      return typeof committedAuthzVersion === 'number'
        ? this.principalContextInvalidator.notifyUserChanged(userId, committedAuthzVersion)
        : this.principalContextInvalidator.invalidateUser(userId);
    };
  }

  /** Unscoped read, for callers that already resolved their own access. */
  list(
    query: ListGroupsQuery = {},
    scope: GroupListScope = { unrestricted: true, organizationalUnitIds: null },
  ): Promise<GroupListPage> {
    return this.execute(() => listGroups(this.prisma, query, scope));
  }

  /**
   * W2.61 (`BA-groups-09`): the caller's permission scope becomes a SQL filter
   * before the page is read, so a group outside the caller's subtree is never
   * loaded — the previous version loaded everything and then filtered in
   * memory, which also made `total` meaningless and paging impossible.
   */
  listAccessible(
    query: ListGroupsQuery,
    actorUserId: string,
  ): Promise<GroupListPage> {
    return this.execute(async () => {
      const context = await this.authorizationContextLoader.loadBySubjectId(actorUserId);
      if (context === null) {
        throw new GroupsError('FORBIDDEN');
      }
      const scope = await resolveGroupListScope(this.prisma, context);
      return listGroups(this.prisma, query, scope);
    });
  }

  /** W2.61: the members of one group, paged; the detail only carries a preview. */
  listMembers(groupId: string, query: ListGroupMembersQuery = {}): Promise<GroupMemberListPage> {
    return this.execute(() => listGroupMembers(this.prisma, groupId, query));
  }

  listMine(actorUserId: string, query: ListMyGroupsQuery = {}): Promise<MyGroupListPage> {
    return this.execute(() =>
      listMyGroups(
        this.prisma,
        this.authorizationContextLoader,
        this.configurationLoader,
        actorUserId,
        query,
      ),
    );
  }

  getById(groupId: string): Promise<GroupResponse> {
    return this.execute(() => getGroup(this.prisma, groupId));
  }

  async create(
    input: CreateGroupInput,
    context: GroupAuditContext = emptyAuditContext,
  ): Promise<GroupResponse> {
    const result = await this.execute(() => createGroup(this.prisma, input, context));
    this.publishScope(result.organizationalUnitId);
    return result;
  }

  /**
   * W2.62 (`BA-groups-10`): the outcome says whether a write happened. A no-op
   * publishes nothing — the group scope did not move, so the admin screens and
   * the socket subscribers have nothing to re-read.
   */
  async update(
    groupId: string,
    input: UpdateGroupInput,
    context: GroupAuditContext = emptyAuditContext,
  ): Promise<UpdateGroupOutcome> {
    const outcome = await this.execute(() => updateGroup(this.prisma, groupId, input, context));
    if (outcome.changed) {
      this.publishScope(outcome.row.organizationalUnitId);
    }
    return outcome;
  }

  /**
   * W2.12 (`BA-groups-01`): the impact preview the delete dialog needs. It reads
   * the same inventory the delete itself enforces, so the dialog and the 409 can
   * never disagree.
   */
  async deleteImpact(groupId: string): Promise<GroupDeleteImpact> {
    return this.execute(async () => {
      const group = await loadGroupRecord(this.prisma, groupId);
      return collectGroupDeleteDependencies(this.prisma, {
        groupId: group.id,
        organizationalUnitId: group.organizationalUnitId,
        isFallback: group.isFallback,
      });
    });
  }

  async delete(
    groupId: string,
    context: GroupAuditContext = emptyAuditContext,
  ): Promise<void> {
    const outcome = await this.execute(() =>
      deleteGroup(this.prisma, groupId, context, {
        cacheInvalidation: this.cacheInvalidation,
      }),
    );
    /*
      W2.43: the versions are already committed with the deletion, so the fast path
      only moves pointers and drops sockets. If Redis is down the durable message is
      still queued and the dispatcher retries it — this call can lose nothing.
    */
    for (const member of outcome.members) {
      await this.invalidatePrincipal()(member.userId, member.authzVersion);
    }
    this.publishScope(outcome.organizationalUnitId);
  }

  async addMember(
    groupId: string,
    userId: string,
    context: GroupAuditContext = emptyAuditContext,
  ): Promise<GroupResponse> {
    const result = await this.execute(() =>
      addGroupMember(
        this.prisma,
        groupId,
        userId,
        this.invalidatePrincipal(),
        context,
        this.cacheInvalidation,
      ),
    );
    this.publishScope(result.organizationalUnitId);
    return result;
  }

  async removeMember(
    groupId: string,
    userId: string,
    context: GroupAuditContext = emptyAuditContext,
  ): Promise<GroupResponse> {
    const result = await this.execute(() =>
      removeGroupMember(
        this.prisma,
        groupId,
        userId,
        this.invalidatePrincipal(),
        context,
        this.outbox,
        this.cacheInvalidation,
      ),
    );
    this.publishScope(result.organizationalUnitId);
    return result;
  }

  private publishScope(organizationalUnitId: string): void {
    this.groupScopeRealtimeHub?.publish({ organizationalUnitId });
  }

  private async execute<T>(operation: () => Promise<T>): Promise<T> {
    try {
      return await operation();
    } catch (error) {
      throw mapGroupsError(error);
    }
  }
}
