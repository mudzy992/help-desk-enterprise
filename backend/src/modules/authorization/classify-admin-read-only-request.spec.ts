import {
  classifyAdminReadOnlyRequest,
  isAdminReadOnlyModuleOwnershipExplicit,
  listAdminReadOnlyModuleCandidates,
  normalizeHttpPath,
  resolveAdminReadOnlyModule,
} from './classify-admin-read-only-request';
import { adminReadOnlyRouteRegistry } from './admin-read-only-route-registry';
import {
  adminReadOnlyModuleKeys,
  adminReadOnlyRouteModules,
} from './read-only-mode.constants';

describe('classifyAdminReadOnlyRequest', () => {
  it('keeps a registered read handler readable on a mutating verb', () => {
    expect(
      classifyAdminReadOnlyRequest({
        method: 'POST',
        path: '/policy-packs/validate',
        handlerIdentity: 'PolicyPacksController.validate',
      }),
    ).toEqual({
      moduleKey: adminReadOnlyModuleKeys.settings,
      isMutation: false,
    });
    expect(
      classifyAdminReadOnlyRequest({
        method: 'POST',
        path: '/config-versions/version-1/shadow',
        handlerIdentity: 'ConfigVersioningController.shadow',
      }),
    ).toEqual({
      moduleKey: adminReadOnlyModuleKeys.settings,
      isMutation: false,
    });
  });

  it('classifies a mutating directory read by handler identity, not by its name', () => {
    // `POST /directory-sync/read` upserts OUs/users (`materializeDirectoryRead`);
    // it used to be exempted as a "read" by a URL allowlist.
    expect(
      classifyAdminReadOnlyRequest({
        method: 'POST',
        path: '/directory-sync/read',
        handlerIdentity: 'DirectorySyncController.read',
      }),
    ).toEqual({
      moduleKey: adminReadOnlyModuleKeys.admin,
      isMutation: true,
    });
  });

  it('fails closed for an unknown mutating handler inside a lockable module', () => {
    expect(
      classifyAdminReadOnlyRequest({
        method: 'POST',
        path: '/settings',
      }),
    ).toEqual({
      moduleKey: adminReadOnlyModuleKeys.settings,
      isMutation: true,
    });
    expect(
      classifyAdminReadOnlyRequest({
        method: 'POST',
        path: '/directory-sync/read',
        handlerIdentity: 'UncataloguedController.read',
      }),
    ).toEqual({
      moduleKey: adminReadOnlyModuleKeys.admin,
      isMutation: true,
    });
    expect(
      classifyAdminReadOnlyRequest({
        method: 'GET',
        path: '/settings',
      }),
    ).toEqual({
      moduleKey: adminReadOnlyModuleKeys.settings,
      isMutation: false,
    });
  });

  it('classifies catalogued writes as mutations of their module', () => {
    expect(
      classifyAdminReadOnlyRequest({
        method: 'POST',
        path: '/organizational-units',
        handlerIdentity: 'OrganizationalUnitsController.create',
      }),
    ).toEqual({
      moduleKey: adminReadOnlyModuleKeys.admin,
      isMutation: true,
    });
    expect(
      classifyAdminReadOnlyRequest({
        method: 'PUT',
        path: '/settings',
        handlerIdentity: 'SettingsController.updateSetting',
      }),
    ).toEqual({
      moduleKey: adminReadOnlyModuleKeys.settings,
      isMutation: true,
    });
    expect(
      classifyAdminReadOnlyRequest({
        method: 'POST',
        path: '/services/service-1/lifecycle',
        handlerIdentity: 'ServicesController.transitionLifecycle',
      }),
    ).toEqual({
      moduleKey: adminReadOnlyModuleKeys.serviceCatalog,
      isMutation: true,
    });
    expect(
      classifyAdminReadOnlyRequest({
        method: 'POST',
        path: '/services/service-1/form/versions',
        handlerIdentity: 'ServiceFormsController.createFormVersion',
      }),
    ).toEqual({
      moduleKey: adminReadOnlyModuleKeys.serviceForms,
      isMutation: true,
    });
    expect(
      classifyAdminReadOnlyRequest({
        method: 'DELETE',
        path: '/sla/rules/rule-1',
        handlerIdentity: 'SlaRulesController.delete',
      }),
    ).toEqual({
      moduleKey: adminReadOnlyModuleKeys.sla,
      isMutation: true,
    });
    expect(
      classifyAdminReadOnlyRequest({
        method: 'PATCH',
        path: '/routing/rules/rule-1',
        handlerIdentity: 'RoutingController.updateRule',
      }),
    ).toEqual({
      moduleKey: adminReadOnlyModuleKeys.routing,
      isMutation: true,
    });
  });

  it('ignores non-admin routes', () => {
    expect(
      classifyAdminReadOnlyRequest({
        method: 'POST',
        path: '/auth/login',
        handlerIdentity: 'AuthenticationController.login',
      }),
    ).toBeNull();
  });

  it('owns service form paths as a declared sub-module of the catalog', () => {
    expect(
      resolveAdminReadOnlyModule('/services/service-1/form/versions'),
    ).toEqual({
      moduleKey: adminReadOnlyModuleKeys.serviceForms,
      candidateModuleKeys: [
        adminReadOnlyModuleKeys.serviceForms,
        adminReadOnlyModuleKeys.serviceCatalog,
      ],
    });
    expect(
      isAdminReadOnlyModuleOwnershipExplicit(
        listAdminReadOnlyModuleCandidates('/services/service-1/form'),
      ),
    ).toBe(true);
    expect(
      resolveAdminReadOnlyModule('/services/service-1/formula'),
    ).toEqual({
      moduleKey: adminReadOnlyModuleKeys.serviceCatalog,
      candidateModuleKeys: [adminReadOnlyModuleKeys.serviceCatalog],
    });
    expect(
      isAdminReadOnlyModuleOwnershipExplicit(
        listAdminReadOnlyModuleCandidates('/settings'),
      ),
    ).toBe(true);
    expect(
      isAdminReadOnlyModuleOwnershipExplicit([
        adminReadOnlyModuleKeys.settings,
        adminReadOnlyModuleKeys.sla,
      ]),
    ).toBe(false);
  });
});


/*
 * W2.57 / `BA-authorization-08` — every URL spelling the router accepts must
 * produce the same read-only decision. The variants below are the ones measured
 * against this application's Express version (2026-12-01): a trailing slash and
 * any letter case still reach the handler (`/settings/rules/` → 200,
 * `/SETTINGS/RULES` → 200, handler runs with `req.path` exactly as sent), while
 * duplicate slashes are a 404 — collapsed here as defence in depth, not because
 * the router routes them.
 */
describe('normalizeHttpPath', () => {
  it('canonicalises the spellings the router treats as the same route', () => {
    const cases: ReadonlyArray<readonly [unknown, string]> = [
      ['', '/'],
      ['   ', '/'],
      ['/', '/'],
      ['//', '/'],
      ['settings', '/settings'],
      ['/settings/', '/settings'],
      ['/settings///', '/settings'],
      ['//settings//rules', '/settings/rules'],
      ['/SETTINGS/Rules', '/settings/rules'],
      ['/settings/rules?flag=1', '/settings/rules'],
      ['/settings/rules#frag', '/settings/rules'],
      [' /sla/ ', '/sla'],
      [undefined, '/'],
      [null, '/'],
      [42, '/'],
    ];
    for (const [input, expected] of cases) {
      expect(normalizeHttpPath(input)).toBe(expected);
    }
  });
});

describe('read-only classification is invariant to URL spelling', () => {
  const canonicalPaths = [
    '/settings',
    '/sla',
    '/directory-sync',
    '/policy-packs',
    '/config-versions',
    '/integration-jobs',
    '/organizational-units',
    '/routing',
    '/services',
    '/service-categories',
    '/services/service-1/form',
    '/settings/security',
  ];

  const spellings = (path: string): readonly string[] => [
    path,
    `${path}/`,
    `${path}///`,
    `${path}?flag=1`,
    `${path}#fragment`,
    path.toUpperCase(),
    path.toLowerCase(),
    path.replace(/^\//, '//'),
    path.replace(/^\//, ''),
    path.replace(/\//g, '//'),
  ];

  it.each(canonicalPaths)('answers identically for every spelling of %s', (path) => {
    const expectedResolve = resolveAdminReadOnlyModule(path);
    const expectedPost = classifyAdminReadOnlyRequest({ method: 'POST', path });
    const expectedGet = classifyAdminReadOnlyRequest({ method: 'GET', path });
    expect(expectedResolve).not.toBeNull();
    for (const spelling of spellings(path)) {
      expect([spelling, resolveAdminReadOnlyModule(spelling)]).toEqual([
        spelling,
        expectedResolve,
      ]);
      expect([spelling, classifyAdminReadOnlyRequest({ method: 'POST', path: spelling })]).toEqual([
        spelling,
        expectedPost,
      ]);
      expect([spelling, classifyAdminReadOnlyRequest({ method: 'GET', path: spelling })]).toEqual([
        spelling,
        expectedGet,
      ]);
    }
  });

  it('fails closed on an uppercased admin path with an uncatalogued handler', () => {
    // Before W2.57 the prefix resolver returned null here, so read-only mode did
    // not apply at all — while the router still delivered the request.
    expect(
      classifyAdminReadOnlyRequest({
        method: 'POST',
        path: '/SETTINGS/security',
        handlerIdentity: 'UncataloguedController.update',
      }),
    ).toEqual({
      moduleKey: adminReadOnlyModuleKeys.settings,
      isMutation: true,
    });
  });

  it('keeps the handler identity authoritative over the URL spelling', () => {
    expect(
      classifyAdminReadOnlyRequest({
        method: 'POST',
        path: '/SETTINGS/POLICY-PACKS/validate/',
        handlerIdentity: 'PolicyPacksController.validate',
      }),
    ).toEqual({
      moduleKey: adminReadOnlyModuleKeys.settings,
      isMutation: false,
    });
  });

  it('keeps every registered route and module prefix canonical', () => {
    // The registry stores route *templates*, and a parameter keeps its camelCase
    // name (`:serviceId`), so the comparison replaces parameters with a
    // placeholder first. What is left is what the guard is for: no trailing
    // slash, no duplicate slash, no query, lowercase literal segments.
    const withPlaceholders = (path: string): string => path.replace(/:[^/]+/g, 'x');
    const nonCanonical = [
      ...adminReadOnlyRouteRegistry.map((route) => route.path),
      ...adminReadOnlyRouteModules.map((route) => route.pathPrefix),
    ].filter((path) => normalizeHttpPath(withPlaceholders(path)) !== withPlaceholders(path));
    expect(nonCanonical).toEqual([]);
  });
});
