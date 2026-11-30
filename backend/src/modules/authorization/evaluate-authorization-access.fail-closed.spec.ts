import { authorizationDecisionReasons } from './authorization-decision-reason';
import { permissionKeys } from './authorization.constants';
import {
  createTestAuthorizationContext,
  createTestDecisionInput,
} from './create-test-authorization-context';
import {
  decideAuthorizationAccess,
  evaluateAuthorizationAccess,
} from './evaluate-authorization-access';

describe('evaluateAuthorizationAccess fail-closed', () => {
  it('denies a missing or incomplete identity', () => {
    expect(evaluateAuthorizationAccess(createTestDecisionInput({ context: null }))).toBe(false);
    expect(
      evaluateAuthorizationAccess(
        createTestDecisionInput({
          context: createTestAuthorizationContext({ subjectId: '   ' }),
        }),
      ),
    ).toBe(false);
  });

  it('denies empty role or permission requirement tokens', () => {
    expect(
      evaluateAuthorizationAccess(
        createTestDecisionInput({
          requiredPermissions: ['   '],
          context: createTestAuthorizationContext({
            isLocalOnly: true,
            isSuperAdmin: true,
            assignments: [],
          }),
        }),
      ),
    ).toBe(false);
    expect(
      evaluateAuthorizationAccess(
        createTestDecisionInput({
          requiredRoles: [''],
          requiredPermissions: [],
        }),
      ),
    ).toBe(false);
  });

  it('denies when no role, permission, or OU requirement is declared', () => {
    expect(
      evaluateAuthorizationAccess(
        createTestDecisionInput({
          requiredPermissions: [],
          requireOrganizationalUnitScope: false,
        }),
      ),
    ).toBe(false);
  });

  it('denies missing or blank OU scope when OU access is required', () => {
    expect(
      evaluateAuthorizationAccess(
        createTestDecisionInput({
          requireOrganizationalUnitScope: true,
          organizationalUnitId: null,
          organizationalUnitPath: '/Korisnici',
        }),
      ),
    ).toBe(false);
    expect(
      evaluateAuthorizationAccess(
        createTestDecisionInput({
          requireOrganizationalUnitScope: true,
          organizationalUnitId: 'ou-zenica',
          organizationalUnitPath: '',
        }),
      ),
    ).toBe(false);
  });

  it('denies missing service scope when a service scope is required', () => {
    expect(
      evaluateAuthorizationAccess(
        createTestDecisionInput({
          requiredPermissions: [permissionKeys.serviceFormsWrite],
          requireServiceScope: true,
          serviceId: null,
        }),
      ),
    ).toBe(false);
  });

  it('denies SuperAdmin when isLocalOnly is false', () => {
    expect(
      evaluateAuthorizationAccess(
        createTestDecisionInput({
          context: createTestAuthorizationContext({
            isLocalOnly: false,
            isSuperAdmin: true,
            assignments: [],
          }),
          requiredPermissions: [permissionKeys.settingsWrite],
        }),
      ),
    ).toBe(false);
  });
});

/*
  W2.55 (`BA-authorization-06`). Before this package the only test a requirement
  token had to pass was "not blank", and the SuperAdmin branch sat *above* the
  assignment loop — so a typo locked every normal user out and allowed the one
  account that could fix it.
*/
describe('decideAuthorizationAccess unknown requirement tokens', () => {
  const localSuperAdmin = () =>
    createTestAuthorizationContext({
      isLocalOnly: true,
      isSuperAdmin: true,
      assignments: [],
    });

  it('denies an unknown permission token for local SuperAdmin', () => {
    const decision = decideAuthorizationAccess(
      createTestDecisionInput({
        context: localSuperAdmin(),
        requiredPermissions: ['ticket.reed' as never],
      }),
    );
    expect(decision.allowed).toBe(false);
    expect(decision.reason).toBe(authorizationDecisionReasons.unknownRequirementTokens);
  });

  it('denies an unknown role token for local SuperAdmin', () => {
    const decision = decideAuthorizationAccess(
      createTestDecisionInput({
        context: localSuperAdmin(),
        requiredRoles: ['ADMINN' as never],
        requiredPermissions: [],
      }),
    );
    expect(decision.allowed).toBe(false);
    expect(decision.reason).toBe(authorizationDecisionReasons.unknownRequirementTokens);
  });

  it('still allows the same account with a catalog token', () => {
    expect(
      evaluateAuthorizationAccess(
        createTestDecisionInput({
          context: localSuperAdmin(),
          requiredPermissions: [permissionKeys.settingsWrite],
        }),
      ),
    ).toBe(true);
  });

  it('distinguishes a blank token from an unknown one', () => {
    expect(
      decideAuthorizationAccess(createTestDecisionInput({ requiredPermissions: ['   '] })).reason,
    ).toBe(authorizationDecisionReasons.invalidRequirementTokens);
    expect(
      decideAuthorizationAccess(
        createTestDecisionInput({ requiredPermissions: ['settings.writ' as never] }),
      ).reason,
    ).toBe(authorizationDecisionReasons.unknownRequirementTokens);
  });
});
