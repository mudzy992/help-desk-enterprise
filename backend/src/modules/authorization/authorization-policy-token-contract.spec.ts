import { ExecutionContext, SetMetadata } from '@nestjs/common';
import { Reflector } from '@nestjs/core';
import { authorizationDecisionReasons } from './authorization-decision-reason';
import { allPermissionKeys } from './authorization.constants';
import { permissionCatalogEntries } from './permission-catalog';
import {
  AUTHORIZATION_PERMISSION_MATCH_MODE_KEY,
  AUTHORIZATION_REQUIRED_PERMISSIONS_KEY,
  AUTHORIZATION_REQUIRED_ROLES_KEY,
  permissionKeys,
} from './authorization.constants';
import {
  assertKnownPermissionKeys,
  assertKnownRoleKeys,
  isAuthorizationRoleKey,
  isPermissionKey,
  unknownPermissionKeys,
  unknownRoleKeys,
  UnknownAuthorizationTokenError,
} from './authorization-key-catalog';
import { AuditPermissions } from './audit-permissions.decorator';
import { readAuthorizationRequirements } from './read-authorization-requirements';
import { RequireAllPermissions } from './require-all-permissions.decorator';
import { RequirePermissions } from './require-permissions.decorator';
import { RequireRoles } from './require-roles.decorator';
import { evaluateAuthorizationRequest } from './evaluate-authorization-request';
import type { AuthorizationContext } from './authorization.types';
import type { AuthorizationPrincipal } from '../authentication/authentication.types';

/**
 * W2.55 (`BA-authorization-06`) — three layers, one contract.
 *
 * 1. **Compile time:** a decorator argument that is not in the catalog does not
 *    type-check. The `@ts-expect-error` lines below are the test: if the union
 *    types are ever widened back to `string`, those lines stop being errors and
 *    this suite fails to compile.
 * 2. **Module load:** the same token passed through a cast or a spread is rejected
 *    by the runtime assertion, so the process cannot start with a policy that
 *    silently names a permission nobody has.
 * 3. **Request time:** policy metadata that never went through a decorator (a
 *    hand-written `SetMetadata`, a reflector double) is still answered by the
 *    catalog — *before* the SuperAdmin bypass, so the account that could fix the
 *    typo is not the account for which it stays invisible.
 */
const localSuperAdmin: AuthorizationContext = {
  subjectId: 'super-admin-1',
  isLocalOnly: true,
  isSuperAdmin: true,
  assignments: [],
};

const principal: AuthorizationPrincipal = {
  subjectId: 'super-admin-1',
  email: 'root@example.test',
  displayName: 'Super Admin',
  isLocalOnly: true,
};

describe('authorization policy tokens are catalog-bound', () => {
  describe('compile time', () => {
    it('refuses a permission that is not in the catalog', () => {
      expect(() =>
        // @ts-expect-error `ticket.reed` is not a permission key.
        RequirePermissions('ticket.reed'),
      ).toThrow(UnknownAuthorizationTokenError);
      expect(() =>
        // @ts-expect-error `settings.writ` is not a permission key.
        RequireAllPermissions('settings.writ'),
      ).toThrow(UnknownAuthorizationTokenError);
      expect(() =>
        // @ts-expect-error `settings.write.` is not a permission key.
        AuditPermissions('settings.write.'),
      ).toThrow(UnknownAuthorizationTokenError);
    });

    it('refuses a role that is not in the catalog', () => {
      expect(() =>
        // @ts-expect-error `ADMINN` is not a role key.
        RequireRoles('ADMINN'),
      ).toThrow(UnknownAuthorizationTokenError);
    });

    it('accepts catalog constants without a cast', () => {
      expect(() => RequirePermissions(permissionKeys.settingsWrite)).not.toThrow();
      expect(() => RequireRoles('ADMIN')).not.toThrow();
    });
  });

  describe('module load', () => {
    it('names the token and the decorator that carried it', () => {
      expect(() => RequirePermissions('ticket.reed' as never)).toThrow(
        /Unknown authorization permission token "ticket\.reed" in @RequirePermissions/,
      );
      expect(() => RequireRoles('SUPER_ADMIN ' as never)).toThrow(
        /Unknown authorization role token "SUPER_ADMIN " in @RequireRoles/,
      );
    });

    it('reports every unknown token, not only the first', () => {
      expect(() => RequirePermissions('a.b' as never, 'c.d' as never)).toThrow(/"a\.b", "c\.d"/);
    });

    it('keeps the metadata shape the guard reads', () => {
      class Handler {
        @RequireAllPermissions(permissionKeys.settingsRead, permissionKeys.settingsWrite)
        @RequireRoles('ADMIN', 'SUPER_ADMIN')
        handle(): void {}
      }
      const permissions = Reflect.getMetadata(
        AUTHORIZATION_REQUIRED_PERMISSIONS_KEY,
        Handler.prototype.handle,
      );
      const matchMode = Reflect.getMetadata(
        AUTHORIZATION_PERMISSION_MATCH_MODE_KEY,
        Handler.prototype.handle,
      );
      const roles = Reflect.getMetadata(AUTHORIZATION_REQUIRED_ROLES_KEY, Handler.prototype.handle);
      expect(permissions).toEqual([permissionKeys.settingsRead, permissionKeys.settingsWrite]);
      expect(matchMode).toBe('all');
      expect(roles).toEqual(['ADMIN', 'SUPER_ADMIN']);
    });
  });

  /*
    The union type proves "every catalog entry names a real token"; it cannot prove
    the other direction — a token with no catalog entry would be a permission the
    RBAC matrix cannot show or grant. Counted, not asserted by eye.
  */
  it('keeps the token catalog and the permission catalog in step', () => {
    const entryKeys = permissionCatalogEntries.map((entry) => entry.key);
    expect(new Set(entryKeys).size).toBe(entryKeys.length);
    expect([...allPermissionKeys].sort((left, right) => left.localeCompare(right))).toEqual(
      [...entryKeys].sort((left, right) => left.localeCompare(right)),
    );
  });

  describe('catalog predicates', () => {
    it('answers membership from one place', () => {
      expect(isPermissionKey(permissionKeys.ticketMerge)).toBe(true);
      expect(isPermissionKey('ticket.merge.')).toBe(false);
      expect(isAuthorizationRoleKey('PROBLEM_MANAGER')).toBe(true);
      expect(isAuthorizationRoleKey('problem_manager')).toBe(false);
      expect(unknownPermissionKeys([permissionKeys.ticketMerge, 'nope'])).toEqual(['nope']);
      expect(unknownRoleKeys(['nope', 'AGENT', 'agent'])).toEqual(['nope', 'agent']);
      expect(() => assertKnownPermissionKeys([permissionKeys.ticketMerge], 'test')).not.toThrow();
      expect(() => assertKnownRoleKeys(['AGENT'], 'test')).not.toThrow();
    });
  });

  describe('request time', () => {
    /*
      A route whose metadata was written by hand — the shape a wrong `SetMetadata`,
      a mis-typed helper or a future dynamic policy would produce. Reads and
      decision are the real ones; only the database lookups are stubbed.
    */
    class HandWrittenMetadataHandler {
      handle(): void {}
    }
    Reflect.defineMetadata(
      AUTHORIZATION_REQUIRED_PERMISSIONS_KEY,
      ['ticket.reed'],
      HandWrittenMetadataHandler.prototype.handle,
    );
    class HandWrittenRoleHandler {
      handle(): void {}
    }
    Reflect.defineMetadata(
      AUTHORIZATION_REQUIRED_ROLES_KEY,
      ['ADMINN'],
      HandWrittenRoleHandler.prototype.handle,
    );

    const context = (handler: () => void, controller: object): ExecutionContext =>
      ({
        switchToHttp: () => ({ getRequest: () => ({}) }),
        getHandler: () => handler,
        getClass: () => controller,
      }) as unknown as ExecutionContext;

    const lookups = {
      loadBySubjectId: async () => localSuperAdmin,
      loadOrganizationalUnitPath: async () => null,
      serviceExists: async () => false,
    };

    it('does not silently drop the unknown token on the way to the decision', async () => {
      const requirements = readAuthorizationRequirements(
        new Reflector(),
        context(HandWrittenMetadataHandler.prototype.handle, HandWrittenMetadataHandler),
        { requireOrganizationalUnitScope: false },
      );
      expect(requirements.requiredPermissions).toEqual(['ticket.reed']);
    });

    it('denies the route for local SuperAdmin instead of bypassing it', async () => {
      const evaluation = await evaluateAuthorizationRequest(
        {
          principal,
          requirements: readAuthorizationRequirements(
            new Reflector(),
            context(HandWrittenMetadataHandler.prototype.handle, HandWrittenMetadataHandler),
            { requireOrganizationalUnitScope: false },
          ),
          organizationalUnitId: null,
          serviceId: null,
        },
        lookups,
      );
      expect(evaluation.allowed).toBe(false);
      expect(evaluation.reason).toBe(authorizationDecisionReasons.unknownRequirementTokens);
    });

    it('denies an unknown role token the same way', async () => {
      const evaluation = await evaluateAuthorizationRequest(
        {
          principal,
          requirements: readAuthorizationRequirements(
            new Reflector(),
            context(HandWrittenRoleHandler.prototype.handle, HandWrittenRoleHandler),
            { requireOrganizationalUnitScope: false },
          ),
          organizationalUnitId: null,
          serviceId: null,
        },
        lookups,
      );
      expect(evaluation.allowed).toBe(false);
      expect(evaluation.reason).toBe(authorizationDecisionReasons.unknownRequirementTokens);
    });

    /*
      Metadata that carries no usable token at all used to mean "this route has no
      requirement" only if the array were empty; a list of numbers is dropped by the
      reader, which is still fail-closed: no requirement + no OU scope is a deny.
    */
    it('stays fail-closed when metadata holds no string at all', async () => {
      class GarbageHandler {
        handle(): void {}
      }
      Reflect.defineMetadata(
        AUTHORIZATION_REQUIRED_PERMISSIONS_KEY,
        [42, null, { key: permissionKeys.settingsWrite }],
        GarbageHandler.prototype.handle,
      );
      const requirements = readAuthorizationRequirements(
        new Reflector(),
        context(GarbageHandler.prototype.handle, GarbageHandler),
        { requireOrganizationalUnitScope: false },
      );
      expect(requirements.requiredPermissions).toEqual([]);
      const evaluation = await evaluateAuthorizationRequest(
        { principal, requirements, organizationalUnitId: null, serviceId: null },
        lookups,
      );
      expect(evaluation.allowed).toBe(false);
      expect(evaluation.reason).toBe(authorizationDecisionReasons.missingAuthorizationRequirement);
      expect(SetMetadata(AUTHORIZATION_REQUIRED_PERMISSIONS_KEY, [])).toBeInstanceOf(Function);
    });
  });
});
