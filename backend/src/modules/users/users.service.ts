import { Injectable, Logger, Optional } from '@nestjs/common';
import { PrismaService } from '../../common/prisma/prisma.service';
import { TransactionalOutboxService } from '../../common/outbox/transactional-outbox.service';
import type { CacheInvalidationService } from '../../common/cache-invalidation/cache-invalidation.service';
import { DirectorySyncService } from '../directory-sync/directory-sync.service';
import { PrincipalContextInvalidator } from '../../common/principal-context/principal-context-invalidator.service';
import { HibpPasswordChecker } from '../authentication/security/hibp-password-checker';
import { SettingsService } from '../settings/settings.service';
import { SmtpMailTransport } from '../notifications/email/smtp-mail-transport';
// W2.10b: this must stay a **value** import. With `import type` the emitted
// decorator metadata for the parameter is `Object`, so `@Optional()` silently
// injects `undefined` and every user list comes back empty (`X-Total-Count: 0`)
// while the guard still admits the caller. See `users.module.di.spec.ts`.
import { AuthorizationContextLoader } from '../authorization/authorization-context.loader';
// W2.22 (`BA-users-03`): value import on purpose — the boundary must be a real
// instance in production wiring; `@Optional()` only keeps unit constructions valid.
import { AccountSecurityBoundaryService } from '../authentication/security/account-security-boundary.service';
import { assignUserRole } from './assign-user-role';
import { createUser } from './create-user';
import { deleteUser } from './delete-user';
import { linkUserDirectoryIdentity } from './link-user-directory-identity';
import { listUserRoles } from './list-user-roles';
import { listUsersSummary, listUsersSummaryPage } from './list-users-summary';
import { resolveUserListScope } from './resolve-user-list-scope';
import { readDisabledPolicyPackKeys } from '../policy-packs/read-disabled-policy-pack-keys';
import { mapUsersError } from './map-users-error';
import type { PrincipalInvalidationHook } from '../../common/principal-context/principal-context.types';
import { removeUserRole } from './remove-user-role';
import type { ListUsersSummaryOptions } from './list-users-summary';
import { resetUserTemporaryPassword } from './reset-user-temporary-password';
import { unlinkUserDirectoryIdentity } from './unlink-user-directory-identity';
import { updateUser } from './update-user';
import type {
  AssignUserRoleInput,
  CreateUserInput,
  CreateUserResponse,
  RemoveUserRoleInput,
  ResetUserPasswordResponse,
  UpdateUserInput,
  UserAuditContext,
  UserRoleResponse,
  UserSummaryResponse,
} from './users.types';

const emptyAuditContext: UserAuditContext = { actorUserId: null, requestId: null };

@Injectable()
export class UsersService {
  private readonly logger = new Logger(UsersService.name);

  constructor(
    private readonly prisma: PrismaService,
    private readonly settingsService: SettingsService,
    private readonly mailTransport: SmtpMailTransport,
    private readonly directorySyncService: DirectorySyncService,
    // Phase 2.2: optional so a unit test can build the service without Redis and
    // without the invalidation wiring; the module always provides it.
    @Optional()
    private readonly principalContextInvalidator?: PrincipalContextInvalidator,
    // Paket 5.4.0-d (M5): the online Pwned Passwords check for temporary
    // passwords. Optional so a unit test can build the service without a
    // network transport; the module always provides the real checker. Kept
    // last on purpose: existing positional construction keeps its meaning.
    @Optional()
    private readonly hibpPasswordChecker?: HibpPasswordChecker,
    // W2.10 (BA-users-01): the list has no resource id to scope, so it reads the
    // caller's units itself. Optional keeps every existing positional test
    // construction working; the module always provides the real loader, and a
    // missing loader narrows the list to nothing instead of widening it.
    @Optional()
    private readonly authorizationContextLoader?: AuthorizationContextLoader,
    // W2.22 (`BA-users-03`): deactivate/link/unlink cut the account's credential
    // boundary (session cutoff + sessions + local MFA factors) in the same
    // transaction. Optional keeps every existing positional construction working;
    // the module always provides it and `users.security-boundary.wiring.spec.ts`
    // fails if that ever stops being true.
    @Optional()
    private readonly securityBoundary?: AccountSecurityBoundaryService,
    // W2.26 (`BA-users-02`): the account-creation commit writes its durable
    // temporary-password delivery intent on the same transaction. Optional keeps
    // every existing positional construction working; the module always provides it
    // and without it creation degrades to handing the secret back to the caller.
    @Optional()
    private readonly outbox?: TransactionalOutboxService,
    /*
      W2.44 (`BA-users-06`): the durable half of principal invalidation. When
      present, every grant/revoke/deactivate/delete commits one
      `cache.invalidate.authz.user` message with the version it bumped, and
      `UserPrincipalInvalidationDispatcher` (a required provider) delivers it with
      retry and dead-letter. Optional only so unit constructions stay small.
    */
    @Optional()
    private readonly cacheInvalidation?: CacheInvalidationService,
  ) {}

  /** Phase 2.2: hands the mutation functions the authorization cache hook. */
  private invalidatePrincipal(): PrincipalInvalidationHook {
    return (userId, committedAuthzVersion) => {
      if (this.principalContextInvalidator === undefined) {
        return Promise.resolve(null);
      }
      /*
        W2.44: the mutation already committed the version, so this must not bump a
        second time — it publishes the committed one (`notifyUserChanged`). It is
        only the fast path; the durable message is already in the outbox.
      */
      return typeof committedAuthzVersion === 'number'
        ? this.principalContextInvalidator.notifyUserChanged(
            userId,
            committedAuthzVersion,
          )
        : this.principalContextInvalidator.invalidateUser(userId);
    };
  }

  /**
   * Paket 5.3.2 (§4.4): the summary marks a pack as inactive when settings
   * switched it off, so the list has to know the disabled keys. Callers may
   * pass them explicitly (tests, single-user reloads); otherwise they are read
   * once per request from the settings registry.
   */
  private async withPolicyPackState(
    options: ListUsersSummaryOptions,
  ): Promise<ListUsersSummaryOptions> {
    if (options.disabledPolicyPackKeys !== undefined) {
      return options;
    }
    return {
      ...options,
      disabledPolicyPackKeys: await readDisabledPolicyPackKeys(
        this.settingsService,
      ),
    };
  }

  listSummary(
    options: ListUsersSummaryOptions = {},
  ): Promise<readonly UserSummaryResponse[]> {
    return this.execute(async () =>
      listUsersSummary(
        this.prisma,
        await this.withPolicyPackState(options),
      ),
    );
  }

  listSummaryPage(options: ListUsersSummaryOptions = {}) {
    return this.execute(async () =>
      listUsersSummaryPage(
        this.prisma,
        await this.withPolicyPackState(options),
      ),
    );
  }

  /**
   * W2.10 (`BA-users-01`): the HTTP list is the only read whose scope lives in
   * neither the URL nor the body. The caller's assignments decide which units
   * are visible; `organizationalUnitIds` is then resolved once per request and
   * pushed into the same query (and into the `total` count).
   */
  listSummaryPageForActor(
    actorUserId: string | null,
    options: ListUsersSummaryOptions = {},
  ): Promise<{ readonly items: readonly UserSummaryResponse[]; readonly total: number }> {
    return this.execute(async () => {
      if (this.authorizationContextLoader === undefined) {
        // Fail closed, but never silently: a missing loader narrows the list to
        // nothing, which looks like "no users exist" in the admin screen.
        this.logger.error(
          'user list scope unavailable: authorization context loader is not wired',
        );
      }
      const scope = resolveUserListScope(
        actorUserId === null || actorUserId.trim().length === 0
          ? null
          : await this.authorizationContextLoader?.loadBySubjectId(actorUserId.trim()),
      );
      const organizationalUnitIds = scope.unrestricted
        ? undefined
        : await this.resolveOrganizationalUnitIdsInScope(scope.organizationalUnitPaths);
      return listUsersSummaryPage(
        this.prisma,
        await this.withPolicyPackState({ ...options, organizationalUnitIds }),
      );
    });
  }

  /**
   * `ouPath` is the application identity of the tree, so a subtree is a prefix
   * match on the same rule the authorization evaluator uses (W2.9 keeps both in
   * `doesOrganizationalUnitScopeCover`; here the match happens in SQL).
   */
  private async resolveOrganizationalUnitIdsInScope(
    paths: readonly string[],
  ): Promise<readonly string[]> {
    if (paths.length === 0) {
      return [];
    }
    const units = await this.prisma.organizationalUnit.findMany({
      where: {
        OR: paths.flatMap((path) => [
          { ouPath: path },
          { ouPath: { startsWith: `${path}/` } },
        ]),
      },
      select: { id: true },
    });
    return units.map((unit) => unit.id);
  }

  create(input: CreateUserInput): Promise<CreateUserResponse> {
    return this.execute(() =>
      createUser(this.prisma, input, {
        settingsService: this.settingsService,
        mailTransport: this.mailTransport,
        hibpChecker: this.hibpPasswordChecker,
        outbox: this.outbox,
      }),
    );
  }

  resetTemporaryPassword(
    userId: string,
    context: UserAuditContext = emptyAuditContext,
  ): Promise<ResetUserPasswordResponse> {
    return this.execute(() =>
      resetUserTemporaryPassword(
        this.prisma,
        userId,
        {
          settingsService: this.settingsService,
          mailTransport: this.mailTransport,
          hibpChecker: this.hibpPasswordChecker,
          invalidatePrincipal: this.invalidatePrincipal(),
        },
        context,
      ),
    );
  }

  linkDirectoryIdentity(
    input: { readonly userId: string; readonly directoryExternalId: string },
    context: UserAuditContext = emptyAuditContext,
  ): Promise<UserSummaryResponse> {
    return this.execute(async () => {
      const response = await linkUserDirectoryIdentity({
        prisma: this.prisma,
        directorySyncService: this.directorySyncService,
        userId: input.userId,
        directoryExternalId: input.directoryExternalId,
        context,
        invalidatePrincipal: this.invalidatePrincipal(),
        securityBoundary: this.securityBoundary,
      });
      return response;
    });
  }

  unlinkDirectoryIdentity(
    userId: string,
    context: UserAuditContext = emptyAuditContext,
  ): Promise<ResetUserPasswordResponse> {
    return this.execute(() =>
      unlinkUserDirectoryIdentity(this.prisma, userId, {
        settingsService: this.settingsService,
        mailTransport: this.mailTransport,
        hibpChecker: this.hibpPasswordChecker,
        invalidatePrincipal: this.invalidatePrincipal(),
        securityBoundary: this.securityBoundary,
      }, context),
    );
  }

  update(
    input: UpdateUserInput,
    context: UserAuditContext = emptyAuditContext,
  ): Promise<UserSummaryResponse> {
    return this.execute(() =>
      updateUser(
        this.prisma,
        input,
        this.invalidatePrincipal(),
        context,
        this.securityBoundary,
        this.cacheInvalidation,
      ),
    );
  }

  delete(
    userId: string,
    context: UserAuditContext = emptyAuditContext,
  ): Promise<void> {
    return this.execute(() =>
      deleteUser(
        this.prisma,
        userId,
        this.invalidatePrincipal(),
        context,
        this.cacheInvalidation,
      ),
    );
  }

  listRoles(userId: string): Promise<readonly UserRoleResponse[]> {
    return this.execute(() => listUserRoles(this.prisma, userId));
  }

  assignRole(input: AssignUserRoleInput): Promise<UserRoleResponse> {
    return this.execute(() =>
      assignUserRole(
        this.prisma,
        input,
        this.invalidatePrincipal(),
        this.cacheInvalidation,
      ),
    );
  }

  removeRole(input: RemoveUserRoleInput): Promise<void> {
    return this.execute(() =>
      removeUserRole(
        this.prisma,
        input,
        this.invalidatePrincipal(),
        this.cacheInvalidation,
      ),
    );
  }

  private async execute<T>(operation: () => Promise<T>): Promise<T> {
    try {
      return await operation();
    } catch (error) {
      mapUsersError(error);
    }
  }
}
