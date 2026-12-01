import { Injectable, Optional } from '@nestjs/common';
import type { CacheInvalidationService } from '../../common/cache-invalidation/cache-invalidation.service';
import { PrismaService } from '../../common/prisma/prisma.service';
import { PrincipalContextInvalidator } from '../../common/principal-context/principal-context-invalidator.service';
import { AuthorizationContextLoader } from '../authorization/authorization-context.loader';
import { permissionKeys } from '../authorization/authorization.constants';
import { decideAuthorizationAccess } from '../authorization/evaluate-authorization-access';
import { assertActorManagesOrganizationalUnit } from './assert-organizational-unit-manage-scope';
import { assignUserOrganizationalUnit } from './assign-user-organizational-unit';
import { createOrganizationalUnit } from './create-organizational-unit';
import { deleteOrganizationalUnit } from './delete-organizational-unit';
import { getOrganizationalUnit } from './get-organizational-unit';
import { getOrganizationalUnitSelectionTree } from './get-organizational-unit-selection-tree';
import { getOrganizationalUnitTree } from './get-organizational-unit-tree';
import { listOrganizationalUnitUsers } from './list-organizational-unit-users';
import { mapOrganizationalUnitError } from './map-organizational-unit-error';
import type {
  AssignUserOrganizationalUnitInput,
  CreateOrganizationalUnitInput,
  OrganizationalUnitDetailResponse,
  OrganizationalUnitTreeResponseNode,
  OrganizationalUnitUserPageResponse,
  OrganizationalUnitUserResponse,
  UpdateOrganizationalUnitInput,
} from './organizational-unit.types';
import type {
  OrganizationalUnitAuditContext,
  OrganizationalUnitDeleteResponse,
} from './organizational-unit-delete.types';
import type { OrganizationalUnitPrincipalCommit } from './organizational-unit-principal-invalidation';
import { updateOrganizationalUnit } from './update-organizational-unit';

const emptyAuditContext: OrganizationalUnitAuditContext = {
  actorUserId: null,
  requestId: null,
};

@Injectable()
export class OrganizationalUnitsService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly authorizationContextLoader: AuthorizationContextLoader,
    @Optional()
    private readonly principalContextInvalidator?: PrincipalContextInvalidator,
    /**
     * W2.60 (`BA-organizational-units-05`): the durable invalidation notice of a
     * unit write commits with that write. Optional only so unit constructions stay
     * small — `OrganizationalUnitPrincipalInvalidationDispatcher` is a required
     * provider, so production never runs without a delivery path, and the
     * `authzVersion` fence is committed regardless.
     */
    @Optional()
    private readonly cacheInvalidation?: CacheInvalidationService,
  ) {}

  create(
    input: CreateOrganizationalUnitInput,
    context: OrganizationalUnitAuditContext = emptyAuditContext,
  ): Promise<OrganizationalUnitDetailResponse> {
    return this.execute(() => createOrganizationalUnit(this.prisma, input, context));
  }

  getById(organizationalUnitId: string): Promise<OrganizationalUnitDetailResponse> {
    return this.execute(() => getOrganizationalUnit(this.prisma, organizationalUnitId));
  }

  /**
   * W2.9 (`BA-organizational-units-01`): a caller that holds the manage
   * permission sees only the units that permission covers.
   *
   * W2.36 (`BA-organizational-units-06`): callers **without** it keep the
   * unfiltered tree they need for selectors, but in the minimal shape
   * (`id`, `name`, `type`, `children`) — a USER, an AGENT or a service account
   * has no business reading the LDAP naming, paths and org metadata of the whole
   * company. The full admin projection is reserved for holders of
   * `organizationalUnit.manage`; a caller without an identity gets the minimal
   * shape too, so "no context" can never be the wider answer.
   */
  getTree(
    actorUserId: string | null = null,
  ): Promise<readonly OrganizationalUnitTreeResponseNode[]> {
    return this.execute(async () => {
      const isVisible = await this.resolveTreeVisibility(actorUserId);
      return isVisible === undefined
        ? getOrganizationalUnitSelectionTree(this.prisma)
        : getOrganizationalUnitTree(this.prisma, isVisible);
    });
  }

  update(
    organizationalUnitId: string,
    input: UpdateOrganizationalUnitInput,
    context: OrganizationalUnitAuditContext = emptyAuditContext,
  ): Promise<OrganizationalUnitDetailResponse> {
    return this.execute(async () => {
      await this.assertDestinationParentScope(input, context);
      return updateOrganizationalUnit(
        this.prisma,
        organizationalUnitId,
        input,
        context,
        (committed) => this.publishPrincipals(committed),
        this.cacheInvalidation,
      );
    });
  }

  async delete(
    organizationalUnitId: string,
    context: OrganizationalUnitAuditContext = emptyAuditContext,
  ): Promise<OrganizationalUnitDeleteResponse> {
    const result = await this.execute(() =>
      deleteOrganizationalUnit(
        this.prisma,
        organizationalUnitId,
        context,
        (committed) => this.publishPrincipals(committed),
        this.cacheInvalidation,
      ),
    );
    return { warnings: result.warnings };
  }

  listUsers(
    organizationalUnitId: string,
    input: { readonly take?: number; readonly cursor?: string } = {},
  ): Promise<OrganizationalUnitUserPageResponse> {
    return this.execute(() =>
      listOrganizationalUnitUsers(this.prisma, organizationalUnitId, input),
    );
  }

  async assignUser(
    input: AssignUserOrganizationalUnitInput,
    context: OrganizationalUnitAuditContext = emptyAuditContext,
  ): Promise<OrganizationalUnitUserResponse> {
    return this.execute(async () => {
      await this.assertUserMappingScope(input, context);
      return assignUserOrganizationalUnit(
        this.prisma,
        input,
        context,
        (committed) => this.publishPrincipals(committed),
        this.cacheInvalidation,
      );
    });
  }

  /**
   * The guard decides the unit named in the body. A user being pulled out of a
   * unit the actor does not manage must be refused here as well, otherwise a
   * scoped admin could empty a foreign unit one user at a time.
   */
  private async assertUserMappingScope(
    input: AssignUserOrganizationalUnitInput,
    context: OrganizationalUnitAuditContext,
  ): Promise<void> {
    // The destination is already decided by the guard; when it is absent the
    // operation only removes the mapping, so only the current unit matters.
    await assertActorManagesOrganizationalUnit({
      loader: this.authorizationContextLoader,
      prisma: this.prisma,
      actorUserId: context.actorUserId,
      organizationalUnitId: input.organizationalUnitId,
      allowNullTarget: true,
    });
    const current = await this.prisma.user.findUnique({
      where: { id: input.userId },
      select: { organizationalUnitId: true },
    });
    await assertActorManagesOrganizationalUnit({
      loader: this.authorizationContextLoader,
      prisma: this.prisma,
      actorUserId: context.actorUserId,
      organizationalUnitId: current?.organizationalUnitId ?? null,
      allowNullTarget: true,
    });
  }

  /**
   * Moving a unit is two decisions: the unit itself (guard) and the new parent
   * (here). A null parent means "promote to root", which only a global grant may
   * do.
   */
  private async assertDestinationParentScope(
    input: UpdateOrganizationalUnitInput,
    context: OrganizationalUnitAuditContext,
  ): Promise<void> {
    if (input.parentId === undefined) {
      return;
    }
    await assertActorManagesOrganizationalUnit({
      loader: this.authorizationContextLoader,
      prisma: this.prisma,
      actorUserId: context.actorUserId,
      organizationalUnitId: input.parentId,
    });
  }

  private async resolveTreeVisibility(
    actorUserId: string | null,
  ): Promise<((record: { id: string; ouPath: string }) => boolean) | undefined> {
    if (actorUserId === null || actorUserId.trim().length === 0) {
      return undefined;
    }
    const context = await this.authorizationContextLoader.loadBySubjectId(actorUserId);
    if (context === null || context === undefined) {
      return undefined;
    }
    const managesOrganizationalUnits = context.assignments.some((assignment) =>
      assignment.permissionKeys.includes(permissionKeys.organizationalUnitManage),
    );
    if (!managesOrganizationalUnits) {
      return undefined;
    }
    return (record) =>
      decideAuthorizationAccess({
        context,
        requiredRoles: [],
        requiredPermissions: [permissionKeys.organizationalUnitManage],
        organizationalUnitId: record.id,
        organizationalUnitPath: record.ouPath,
        serviceId: null,
        requireOrganizationalUnitScope: true,
        requireServiceScope: false,
      }).allowed;
  }

  /**
   * W2.60 (`BA-organizational-units-05`): publishes the versions the write already
   * committed — it never bumps again, so it cannot widen the window the commit
   * closed. The transaction owns the fence and the outbox message; this call is
   * only the prompt path, and a failure here delays the tombstone.
   */
  private async publishPrincipals(
    committed: readonly OrganizationalUnitPrincipalCommit[],
  ): Promise<void> {
    if (committed.length === 0 || this.principalContextInvalidator === undefined) {
      return;
    }
    try {
      for (const entry of committed) {
        await this.principalContextInvalidator.notifyUserChanged(
          entry.userId,
          entry.authzVersion,
        );
      }
    } catch {
      // Cache invalidation is best effort; it must not roll back a committed mutation.
    }
  }

  private async execute<T>(operation: () => Promise<T>): Promise<T> {
    try {
      return await operation();
    } catch (error) {
      throw mapOrganizationalUnitError(error);
    }
  }
}
