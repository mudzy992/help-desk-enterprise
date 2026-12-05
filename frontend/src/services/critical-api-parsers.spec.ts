import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { ApiError } from "@/services/api";
import {
  parseAuthenticationLogin,
  parseConfigPackageImportReport,
  parseConfigVersionPage,
  parseCurrentSession,
  parseInstallSetupStatus,
  parseRoutingCoveragePage,
  parseServiceCatalog,
  parseServiceCatalogPage,
  parseServiceCategoryListPage,
  parseServiceCategoryResponse,
  parseServiceResponse,
  parseSettingsRegistry,
  parseTicketPage,
} from "@/services/critical-api-parsers";

const fixtures = JSON.parse(
  readFileSync(
    join(process.cwd(), "..", "contracts", "fixtures", "critical-api-responses.json"),
    "utf8",
  ),
) as Record<string, unknown>;

function invalid(parser: (value: unknown) => unknown, fixture: unknown) {
  try {
    parser(fixture);
    throw new Error("parser accepted malformed fixture");
  } catch (error) {
    expect(error).toBeInstanceOf(ApiError);
    expect((error as ApiError).code).toBe("INVALID_API_RESPONSE");
  }
}

describe("critical API parsers", () => {
  it("accepts every shared cross-layer response fixture", () => {
    expect(parseCurrentSession(fixtures.currentSession).principal.subjectId).toBe("user-agent-1");
    expect(parseAuthenticationLogin(fixtures.authenticationSession)).toMatchObject({
      expiresInSeconds: 3600,
    });
    expect(parseAuthenticationLogin(fixtures.authenticationMfaRequired)).toMatchObject({
      status: "MFA_REQUIRED",
    });
    expect(parseInstallSetupStatus(fixtures.installStatus).isCompleted).toBe(true);
    expect(parseTicketPage(fixtures.ticketPage)).toMatchObject({
      total: 44,
      totalsAsOf: 1_792_659_600_000,
      page: 1,
      pageSize: 50,
    });
    expect(parseRoutingCoveragePage(fixtures.routingCoveragePage).items).toHaveLength(1);
    expect(parseServiceCatalog(fixtures.serviceCatalog)).toHaveLength(1);
    expect(parseServiceCatalogPage(fixtures.serviceCatalogPage).items).toHaveLength(1);
    expect(parseSettingsRegistry(fixtures.settingsRegistry)).toHaveLength(1);
    expect(parseConfigPackageImportReport(fixtures.configPackagePreview).canImport).toBe(true);
  });

  it("validates established and intermediate authentication sessions", () => {
    expect(
      parseAuthenticationLogin({
        expiresInSeconds: 3600,
        principal: { subjectId: "u1", email: "a@b.test", displayName: "A", isLocalOnly: true },
      }),
    ).toMatchObject({ expiresInSeconds: 3600 });
    expect(
      parseAuthenticationLogin({
        status: "MFA_REQUIRED",
        mfaToken: "token",
        expiresInSeconds: 300,
      }),
    ).toMatchObject({ status: "MFA_REQUIRED" });
    invalid(parseAuthenticationLogin, { status: "MFA_REQUIRED", expiresInSeconds: 300 });
  });

  it("accepts a valid session and rejects missing/wrong capability fields", () => {
    const valid = {
      principal: { subjectId: "u1", email: "a@b.test", displayName: "A", isLocalOnly: true },
      isSuperAdmin: false,
      roleKeys: ["AGENT"],
      permissionKeys: ["ticket.read"],
      organizationalUnitId: null,
      organizationalUnitName: null,
    };
    expect(parseCurrentSession(valid).principal.subjectId).toBe("u1");
    invalid(parseCurrentSession, { ...valid, permissionKeys: undefined });
    invalid(parseCurrentSession, { ...valid, isSuperAdmin: "false" });
  });

  /*
    W2.54 (`BA-authorization-05`): the scope-carrying fields are validated when
    present, and stay optional so a frontend deployed ahead of its backend keeps
    working — `hasGlobalPermission` then fails closed instead of over-granting.
  */
  it("validates the grant scope fields of a session", () => {
    const valid = {
      principal: { subjectId: "u1", email: "a@b.test", displayName: "A", isLocalOnly: true },
      isSuperAdmin: false,
      roleKeys: ["ADMIN"],
      permissionKeys: ["settings.write"],
      globalPermissionKeys: [],
      grants: [
        {
          permissionKey: "settings.write",
          organizationalUnitId: "ou-1",
          organizationalUnitPath: "/IT",
          serviceId: null,
        },
      ],
      organizationalUnitId: null,
      organizationalUnitName: null,
    };
    expect(parseCurrentSession(valid).grants).toHaveLength(1);
    expect(parseCurrentSession({ ...valid, grants: undefined }).globalPermissionKeys).toEqual([]);
    invalid(parseCurrentSession, { ...valid, globalPermissionKeys: "settings.write" });
    invalid(parseCurrentSession, {
      ...valid,
      grants: [{ ...valid.grants[0], permissionKey: "" }],
    });
    invalid(parseCurrentSession, {
      ...valid,
      grants: [{ ...valid.grants[0], organizationalUnitId: 7 }],
    });
  });

  it("validates install readiness and summary counters", () => {
    expect(parseInstallSetupStatus({ isCompleted: false }).isCompleted).toBe(false);
    invalid(parseInstallSetupStatus, {});
    invalid(parseInstallSetupStatus, {
      isCompleted: true,
      summary: {
        organizationName: "Acme",
        organizationalUnitCount: "1",
        serviceCount: 1,
        groupCount: 1,
        teamMemberCount: 1,
        enabledAddonKeys: [],
        deferredSteps: [],
      },
    });
  });

  it("validates paginated ticket, routing, and service-catalog envelopes", () => {
    const ticket = {
      id: "ticket-1",
      ticketNumber: "HD-44",
      title: "VPN access",
      status: "IN_PROGRESS",
      priority: "HIGH",
    };
    expect(
      parseTicketPage({ items: [ticket], total: 44, totalsAsOf: 1, page: 1, pageSize: 50 }).items,
    ).toEqual([ticket]);
    const compatiblePage = parseTicketPage({ items: [ticket], total: 44, page: 1, pageSize: 50 });
    expect(compatiblePage.items).toEqual([ticket]);
    expect(compatiblePage.totalsAsOf).toEqual(expect.any(Number));
    invalid(parseTicketPage, { items: {}, total: 0, totalsAsOf: 1, page: 1, pageSize: 50 });
    invalid(parseTicketPage, {
      items: ["not-a-ticket-object"],
      total: 1,
      totalsAsOf: 1,
      page: 1,
      pageSize: 50,
    });
    invalid(parseTicketPage, {
      ...(fixtures.ticketPage as Record<string, unknown>),
      items: [{ id: "ticket-1", number: "HD-44" }],
    });
    invalid(parseRoutingCoveragePage, {
      items: [],
      total: 0,
      take: "100",
      cursor: null,
      nextCursor: null,
    });
    const validService = (fixtures.serviceCatalog as readonly unknown[])[0];
    expect(parseServiceResponse(validService)).toMatchObject({ revision: 1 });
    invalid(parseServiceResponse, {
      ...(validService as Record<string, unknown>),
      revision: 0,
    });
    const servicePage = {
      items: [validService],
      total: 1,
      take: 50,
      cursor: null,
      nextCursor: null,
      hasMore: false,
    };
    expect(parseServiceCatalogPage(servicePage).items).toHaveLength(1);
    for (const revision of [0, -1, 1.5, Number.MAX_SAFE_INTEGER + 1]) {
      invalid(parseServiceCatalogPage, {
        ...servicePage,
        items: [{ ...(validService as Record<string, unknown>), revision }],
      });
    }
    invalid(parseServiceCatalogPage, { ...servicePage, take: 101 });
    invalid(parseServiceCatalogPage, { ...servicePage, hasMore: true });

    const category = {
      id: "category-1",
      revision: 1,
      name: "Operations",
      slug: "operations",
      sortOrder: 10,
      parentId: null,
      createdAt: "2026-09-10T10:00:00.000Z",
      updatedAt: "2026-09-10T10:00:00.000Z",
    };
    const categoryPage = {
      items: [category],
      total: 1,
      take: 50,
      cursor: null,
      nextCursor: null,
      hasMore: false,
    };
    expect(parseServiceCategoryListPage(categoryPage).items).toEqual([category]);
    expect(parseServiceCategoryResponse(category)).toEqual(category);
    invalid(parseServiceCategoryResponse, { ...category, revision: 0 });
    for (const revision of [0, -1, 1.5, Number.MAX_SAFE_INTEGER + 1]) {
      invalid(parseServiceCategoryListPage, {
        ...categoryPage,
        items: [{ ...category, revision }],
      });
    }
    invalid(parseServiceCategoryListPage, { ...categoryPage, take: 101 });
  });

  it("validates service batch and permission-sensitive settings registries", () => {
    const service = {
      id: "s1",
      revision: 1,
      name: "Access",
      slug: "access",
      categoryId: "c1",
      lifecycle: "ACTIVE",
      availability: "OPERATIONAL",
      offeredToRequesters: true,
      openTicketCount: 0,
      runtimeAvailability: {
        isCurrentlyAvailable: true,
        isCurrentlyUnavailable: false,
        hasActiveDowntime: false,
        hasUpcomingDowntime: false,
        upcomingDowntimeCount: 0,
        showStatusInTicketCreate: false,
      },
      activeForm: { fieldCount: 0 },
    };
    expect(parseServiceCatalog([service])).toHaveLength(1);
    invalid(parseServiceCatalog, [{ ...service, openTicketCount: "0" }]);
    invalid(parseSettingsRegistry, [
      {
        key: "private.x",
        description: "x",
        categoryId: "security",
        valueType: "boolean",
        visibility: "private",
        titleKey: "x",
        helpKey: "x",
        isRequired: false,
        isSet: "yes",
        requires: [],
      },
    ]);
  });

  it("validates config package preview trust fields", () => {
    const valid = {
      header: {},
      checksum: "sha256:x",
      signature: "valid",
      signatureKeyId: "primary",
      packageId: "3f2b8c1e-9a4d-4c77-8f10-2b6d5e7a9c01",
      replay: { alreadyImported: false, importedAt: null, importedByUserId: null },
      policy: {
        allowedSourceEnvironments: ["staging"],
        maxAgeDays: 30,
        signingKeysConfigured: true,
        signedPackageRequired: true,
        expiresAt: "2026-11-21T09:00:00.000Z",
      },
      items: [],
      blockingCount: 0,
      canImport: true,
      blockers: [],
    };
    expect(parseConfigPackageImportReport(valid).canImport).toBe(true);
    invalid(parseConfigPackageImportReport, { ...valid, items: null });
    // W3.65: the verdict fields are part of the contract now, not optional extras.
    invalid(parseConfigPackageImportReport, { ...valid, replay: null });
    invalid(parseConfigPackageImportReport, {
      ...valid,
      policy: { ...valid.policy, maxAgeDays: "30" },
    });
    invalid(parseConfigPackageImportReport, { ...valid, blockers: null });
  });

  /*
   * W3.67 (`BA-config-versioning-15`): the list is a page, and the cursor is the only
   * way to ask for the next one. A body shaped like the old bare array must fail here
   * rather than render an empty table with a silent "no more versions".
   */
  it("parses a config version page and rejects a bare array", () => {
    const item = {
      id: "version-9",
      version: 9,
      status: "ACTIVE",
      releaseNotes: null,
      createdByUserId: null,
      activatedAt: "2026-12-07T09:00:00.000Z",
      createdAt: "2026-12-07T08:00:00.000Z",
      updatedAt: "2026-12-07T08:00:00.000Z",
      rollbackOfVersion: 4,
      shadow: null,
      importedFrom: null,
      snapshotIntegrity: "ok",
      snapshotBytes: 4096,
    };

    expect(parseConfigVersionPage({ items: [item], hasMore: true, nextCursor: "7" })).toMatchObject(
      {
        items: [{ id: "version-9", snapshotIntegrity: "ok" }],
        hasMore: true,
        nextCursor: "7",
      },
    );

    const page = { items: [item], hasMore: false, nextCursor: null };
    expect(parseConfigVersionPage(page).hasMore).toBe(false);

    // The old shape is not a page; accepting it would lose the "load more" affordance.
    invalid(parseConfigVersionPage, [item]);
    invalid(parseConfigVersionPage, { ...page, hasMore: true });
    invalid(parseConfigVersionPage, { ...page, nextCursor: "7" });
    invalid(parseConfigVersionPage, { ...page, items: [{ ...item, snapshotIntegrity: "maybe" }] });
    invalid(parseConfigVersionPage, { ...page, items: [{ ...item, version: "9" }] });
    invalid(parseConfigVersionPage, { ...page, items: [{ ...item, snapshotRedactedAt: 7 }] });
  });

  /*
   * W3.68 (`BA-config-versioning-16`): a version whose snapshot the retention policy
   * emptied keeps its row. The wire says so with `snapshotRedactedAt`; a client that
   * dropped the field would render the empty snapshot as the configuration of the day.
   */
  it("keeps the retention marker of an expired version", () => {
    const item = {
      id: "version-3",
      version: 3,
      status: "ROLLED_BACK",
      releaseNotes: "[redacted]",
      createdByUserId: null,
      activatedAt: "2025-02-01T09:00:00.000Z",
      createdAt: "2025-01-30T08:00:00.000Z",
      updatedAt: "2025-02-01T09:00:00.000Z",
      rollbackOfVersion: null,
      shadow: null,
      importedFrom: null,
      snapshotIntegrity: "ok",
      snapshotBytes: 512,
      snapshotRedactedAt: "2028-02-02T02:30:00.000Z",
    };
    expect(
      parseConfigVersionPage({ items: [item], hasMore: false, nextCursor: null }).items[0],
    ).toMatchObject({ snapshotRedactedAt: "2028-02-02T02:30:00.000Z" });

    // Retained in full: the field is null (or absent on an older server), never invented.
    expect(
      parseConfigVersionPage({
        items: [{ ...item, snapshotRedactedAt: null }],
        hasMore: false,
        nextCursor: null,
      }).items[0].snapshotRedactedAt,
    ).toBeNull();
    const { snapshotRedactedAt: _omitted, ...withoutField } = item;
    expect(() =>
      parseConfigVersionPage({ items: [withoutField], hasMore: false, nextCursor: null }),
    ).not.toThrow();
  });
});
