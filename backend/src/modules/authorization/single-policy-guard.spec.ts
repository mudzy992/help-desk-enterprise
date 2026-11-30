import { readdirSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { Reflector } from '@nestjs/core';
import { AUTHENTICATED_PRINCIPAL_REQUEST_KEY } from '../authentication/authenticated-request';
import { SessionAuthenticationGuard } from '../authentication/session-authentication.guard';
import { authorizationDecisionReasons } from './authorization-decision-reason';
import { authorizationRoleKeys, permissionKeys } from './authorization.constants';
import { authorizeHttpExecution } from './authorize-http-execution';
import { readAuthorizationRequirements } from './read-authorization-requirements';
import { RequireOrganizationalUnitScope } from './require-organizational-unit-scope.decorator';
import { RequirePermissions } from './require-permissions.decorator';
import { RequireRoles } from './require-roles.decorator';
import { RoleGuard } from './role.guard';
import { SlaComplianceController } from '../sla/sla-compliance.controller';
import { ReportsController } from '../reports/reports.controller';

jest.mock('../../common/prisma/prisma.service', () => ({
  PrismaService: class PrismaService {},
}));

/*
  W2.56 (`BA-authorization-07`): "one policy guard, one decision, one complete audit
  record" — the acceptance criterion of the finding.

  `reports` and `sla/compliance` stacked `RoleGuard` **and** `OuAccessGuard`. Both
  run `authorizeHttpExecution`, i.e. the same decision twice; the SuperAdmin bypass
  audit is deduplicated per request (`WeakMap`), so the second evaluation never
  reached the audit at all. Today the two carried identical requirements, which is
  exactly why the defect was invisible: the moment a later refactor gave them
  different requirements, the request would be decided by one policy and audited as
  the other.

  Two guards are gone instead of merged: the class already declares
  `@RequireOrganizationalUnitScope`, and `RoleGuard` reads that metadata itself. The
  tests below are the contract that keeps it that way — one static rule for every
  controller, one behavioural proof that the OU scope survived the removal, and one
  audit proof that the single evaluation writes everything the record needs.
*/

/** Controllers whose guard stack carries the authorization policy. */
function controllerSources(root: string): { file: string; source: string }[] {
  const found: { file: string; source: string }[] = [];
  const walk = (directory: string): void => {
    for (const entry of readdirSync(directory, { withFileTypes: true })) {
      const full = path.join(directory, entry.name);
      if (entry.isDirectory()) {
        walk(full);
        continue;
      }
      if (entry.name.endsWith('.controller.ts')) {
        found.push({ file: path.relative(root, full), source: readFileSync(full, 'utf8') });
      }
    }
  };
  walk(path.join(root, 'modules'));
  return found;
}

/** Guard names from every `@UseGuards(...)` in a file, class-level or per handler. */
function guardStacks(source: string): string[][] {
  const stacks: string[][] = [];
  const pattern = /@UseGuards\(([^)]*)\)/g;
  for (const match of source.matchAll(pattern)) {
    stacks.push(
      match[1]
        .split(',')
        .map((name) => name.trim())
        .filter((name) => name.length > 0),
    );
  }
  return stacks;
}

describe('single policy guard (BA-authorization-07)', () => {
  it('no controller stacks RoleGuard and OuAccessGuard', () => {
    const offenders = controllerSources(path.join(__dirname, '..', '..'))
      .filter(({ source }) =>
        guardStacks(source).some(
          (stack) => stack.includes('RoleGuard') && stack.includes('OuAccessGuard'),
        ),
      )
      .map(({ file }) => file);
    expect(offenders).toEqual([]);
  });

  it('the two controllers that carried both guards now carry exactly one', () => {
    for (const controller of [ReportsController, SlaComplianceController]) {
      const guards = ((Reflect.getMetadata('__guards__', controller) ?? []) as unknown[]).map(
        (guard) => (guard as { name: string }).name,
      );
      expect(guards).toContain(SessionAuthenticationGuard.name);
      expect(guards).toContain(RoleGuard.name);
      expect(guards).not.toContain('OuAccessGuard');
    }
  });

  it('keeps the organizational-unit scope without OuAccessGuard', () => {
    const reflector = new Reflector();
    const handler = ReportsController.prototype.listPacks;
    const requirements = readAuthorizationRequirements(
      reflector,
      {
        getHandler: () => handler,
        getClass: () => ReportsController,
      } as never,
      { requireOrganizationalUnitScope: false },
    );

    // The point of the finding: RoleGuard alone still demands the OU scope, because
    // the class declares it and the reader turns that into `requireOrganizationalUnitScope`.
    expect(requirements.requireOrganizationalUnitScope).toBe(true);
    expect(requirements.organizationalUnitScope).toEqual({ field: 'organizationalUnitId' });
    expect(requirements.requiredRoles).toEqual([
      authorizationRoleKeys.admin,
      authorizationRoleKeys.superAdmin,
    ]);
    expect(requirements.requiredPermissions).toEqual([
      permissionKeys.reportsExport,
      permissionKeys.auditExport,
    ]);
  });

  it('writes one audit record per request, complete, with the single guard', async () => {
    const request = Object.assign(
      {
        headers: { 'x-request-id': 'req-single-guard-1' },
        params: { packSlug: 'monthly' },
        query: { organizationalUnitId: 'ou-77' },
        method: 'GET',
        baseUrl: '/reports',
        route: { path: '/packs/:packSlug' },
      },
      {
        [AUTHENTICATED_PRINCIPAL_REQUEST_KEY]: { subjectId: 'super-admin-9', isLocalOnly: true },
      },
    );
    const authorizationService = {
      resolveGroupOrganizationalUnitId: jest.fn().mockResolvedValue(null),
      resolveUserOrganizationalUnitId: jest.fn().mockResolvedValue(null),
      authorizeWithDecision: jest.fn().mockResolvedValue({
        allowed: true,
        reason: authorizationDecisionReasons.superAdminAllowed,
        decisionInput: {} as never,
      }),
      recordSuperAdminBypass: jest.fn().mockResolvedValue(undefined),
    };
    const guard = new RoleGuard(new Reflector(), authorizationService as never);

    await expect(
      guard.canActivate({
        switchToHttp: () => ({ getRequest: () => request }),
        getHandler: () => ReportsController.prototype.exportPack,
        getClass: () => ReportsController,
      } as never),
    ).resolves.toBe(true);

    expect(authorizationService.authorizeWithDecision).toHaveBeenCalledTimes(1);
    expect(authorizationService.recordSuperAdminBypass).toHaveBeenCalledTimes(1);
    expect(authorizationService.recordSuperAdminBypass).toHaveBeenCalledWith(
      expect.objectContaining({
        route: '/reports/packs/:packSlug',
        method: 'GET',
        requiredRoles: [authorizationRoleKeys.admin, authorizationRoleKeys.superAdmin],
        requiredPermissions: [permissionKeys.reportsExport, permissionKeys.auditExport],
        organizationalUnitId: 'ou-77',
        // The record names a resource only for a `*Id` param; `packSlug` is not one,
        // so the audit stays honest instead of guessing (`null`, not "monthly").
        resourceType: null,
        resourceId: null,
      }),
    );
  });

  it('still denies without the shared organizational-unit scope', async () => {
    const authorizationService = {
      resolveGroupOrganizationalUnitId: jest.fn().mockResolvedValue(null),
      resolveUserOrganizationalUnitId: jest.fn().mockResolvedValue(null),
      authorizeWithDecision: jest.fn().mockResolvedValue({
        allowed: false,
        reason: authorizationDecisionReasons.missingOrganizationalUnitScope,
        decisionInput: {} as never,
      }),
      recordSuperAdminBypass: jest.fn().mockResolvedValue(undefined),
    };
    const request = Object.assign(
      { headers: {}, params: {}, query: {}, method: 'GET', baseUrl: '/sla/compliance', route: { path: '/' } },
      { [AUTHENTICATED_PRINCIPAL_REQUEST_KEY]: { subjectId: 'admin-1', isLocalOnly: false } },
    );
    const guard = new RoleGuard(new Reflector(), authorizationService as never);

    await expect(
      guard.canActivate({
        switchToHttp: () => ({ getRequest: () => request }),
        getHandler: () => SlaComplianceController.prototype.getCompliance,
        getClass: () => SlaComplianceController,
      } as never),
    ).rejects.toMatchObject({ response: { code: 'FORBIDDEN' } });
    expect(authorizationService.recordSuperAdminBypass).not.toHaveBeenCalled();
  });
});
