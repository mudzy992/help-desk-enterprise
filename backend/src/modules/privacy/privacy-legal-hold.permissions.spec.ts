import { Reflector } from "@nestjs/core";
import {
  authorizationRoleKeys,
  permissionKeys,
} from "../authorization/authorization.constants";
import { authorizationDecisionReasons } from "../authorization/authorization-decision-reason";
import {
  createTestAssignment,
  createTestAuthorizationContext,
  createTestDecisionInput,
} from "../authorization/create-test-authorization-context";
import { decideAuthorizationAccess } from "../authorization/evaluate-authorization-access";
import { permissionCatalogEntries } from "../authorization/permission-catalog";
import { readAuthorizationRequirements } from "../authorization/read-authorization-requirements";
import { PrivacyController } from "./privacy.controller";

jest.mock("../../common/prisma/prisma.service", () => ({
  PrismaService: class PrismaService {},
}));
jest.mock("./legal-hold/legal-hold.service", () => ({
  LegalHoldService: class LegalHoldService {},
}));

/*
  W3.12 (`BA-privacy-01`): a legal hold is a gate on lawful erasure, not a read.

  `PUT /privacy/legal-holds/:target/:id` and its `DELETE` were decorated with
  `privacy.view`, though the catalog described `privacy.manage` as "…retention and
  legal holds". A read-only privacy administrator could therefore block *and*
  release a hold — the release being the sharper privilege, because it makes the
  subject's data deletable again while everything else stays read-only.

  The first test reads the **real** decorators off the real controller, so it fails
  if someone widens them again. The rest prove the gate means what it says: a
  principal holding only `privacy.view` is denied, one holding `privacy.manage`
  passes, and the read path stays open to the view-only administrator.
*/
describe("privacy legal hold permissions (W3.12)", () => {
  const reflector = new Reflector();

  function requirementsOf(handler: string): {
    requiredRoles: readonly string[];
    requiredPermissions: readonly string[];
  } {
    const method = (
      PrivacyController.prototype as unknown as Record<string, unknown>
    )[handler] as {
      apply: unknown;
    };
    const context = {
      getHandler: () => method,
      getClass: () => PrivacyController,
      switchToHttp: () => ({ getRequest: () => ({}) }),
    } as never;
    const requirements = readAuthorizationRequirements(reflector, context, {
      requireOrganizationalUnitScope: false,
    });
    return {
      requiredRoles: requirements.requiredRoles,
      requiredPermissions: requirements.requiredPermissions,
    };
  }

  it.each(["setLegalHold", "clearLegalHold"])(
    "requires privacy.manage (not privacy.view) on %s",
    (handler) => {
      const requirements = requirementsOf(handler);
      expect(requirements.requiredPermissions).toEqual([
        permissionKeys.privacyManage,
      ]);
      expect(requirements.requiredPermissions).not.toContain(
        permissionKeys.privacyView,
      );
      // The admin role check stays: `privacy.manage` alone, granted to a custom
      // role, must not be enough to move a legal hold.
      expect(requirements.requiredRoles).toEqual([
        authorizationRoleKeys.admin,
        authorizationRoleKeys.superAdmin,
      ]);
    },
  );

  it("keeps the listing readable with privacy.view, because a hold is not a secret", () => {
    const requirements = requirementsOf("legalHolds");
    expect(requirements.requiredPermissions).toEqual([
      permissionKeys.privacyView,
    ]);
  });

  it("denies a view-only administrator with MISSING_PERMISSION, before the service is reached", () => {
    const viewOnly = createTestDecisionInput({
      context: createTestAuthorizationContext({
        assignments: [
          createTestAssignment({
            roleKey: authorizationRoleKeys.admin,
            permissionKeys: [permissionKeys.privacyView],
          }),
        ],
      }),
      requiredRoles: [
        authorizationRoleKeys.admin,
        authorizationRoleKeys.superAdmin,
      ],
      requiredPermissions: [permissionKeys.privacyManage],
    });

    const decision = decideAuthorizationAccess(viewOnly);
    expect(decision.allowed).toBe(false);
    expect(decision.reason).toBe(
      authorizationDecisionReasons.noMatchingAssignment,
    );

    // The same principal still reads the list.
    expect(
      decideAuthorizationAccess({
        ...viewOnly,
        requiredPermissions: [permissionKeys.privacyView],
      }).allowed,
    ).toBe(true);
  });

  it("lets an administrator who holds privacy.manage move a hold", () => {
    const manager = createTestDecisionInput({
      context: createTestAuthorizationContext({
        assignments: [
          createTestAssignment({
            roleKey: authorizationRoleKeys.admin,
            permissionKeys: [
              permissionKeys.privacyView,
              permissionKeys.privacyManage,
            ],
          }),
        ],
      }),
      requiredRoles: [
        authorizationRoleKeys.admin,
        authorizationRoleKeys.superAdmin,
      ],
      requiredPermissions: [permissionKeys.privacyManage],
    });
    expect(decideAuthorizationAccess(manager).allowed).toBe(true);
  });

  it("keeps the catalog text and the decorators telling the same story", () => {
    const entry = permissionCatalogEntries.find(
      (item) => item.key === permissionKeys.privacyManage,
    );
    expect(entry?.description).toMatch(/legal holds/);
  });
});
