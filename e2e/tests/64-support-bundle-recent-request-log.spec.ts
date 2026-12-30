import { randomUUID } from "node:crypto";
import { expect, test } from "@playwright/test";
import JSZip from "jszip";
import { generateActorPassword } from "../helpers/actor-passwords";
import { ApiClient } from "../helpers/api-client";
import { assertDisposableTestAccount } from "../helpers/disposable-account";
import { requireE2ETargetAttestation } from "../helpers/e2e-target-attestation";
import { readE2EEnvironment } from "../helpers/environment";
import { withLoginRateLimitBackoff } from "../helpers/login-with-backoff";
import { withFreshTotpCode } from "../helpers/mfa";

type RunScopedSuperAdmin = {
  readonly userId: string;
  readonly email: string;
  readonly client: ApiClient;
};

type SupportBundleExportRequest = {
  readonly id: string;
  readonly status: "PENDING_APPROVAL" | "APPROVED";
  readonly requestedByUserId: string;
  readonly approvedByUserId: string | null;
  readonly scope: readonly string[];
};

type OrganizationalUnitNode = {
  readonly id: string;
  readonly children?: readonly OrganizationalUnitNode[];
};

type AuditLogRow = {
  readonly action: string;
  readonly entityType: string;
  readonly entityId: string;
  readonly metadata: Record<string, unknown> | null;
};

async function firstOrganizationalUnitId(admin: ApiClient): Promise<string> {
  const tree = await admin.requestJson<
    OrganizationalUnitNode | readonly OrganizationalUnitNode[]
  >("/organizational-units/tree");
  const roots = Array.isArray(tree) ? tree : [tree];
  const pending = [...roots];
  while (pending.length > 0) {
    const node = pending.shift();
    if (node === undefined) break;
    if (node.id.length > 0) return node.id;
    pending.push(...(node.children ?? []));
  }
  throw new Error(
    "[e2e] no organizational unit is available for the temporary SuperAdmin",
  );
}

/**
 * Support-bundle frequency admission is deliberately keyed by actor. Using the
 * shared E2E SuperAdmin made this spec fail on a second CI/dispatch run inside
 * the 15-minute window. Give each run a disposable SuperAdmin so the test can
 * verify a fresh successful export without weakening the production limiter.
 */
async function createRunScopedSuperAdmin(
  admin: ApiClient,
  purpose: "requester" | "approver",
): Promise<RunScopedSuperAdmin> {
  const suffix = randomUUID();
  const email = `e2e.support-bundle-${suffix}@example.com`;
  const organizationalUnitId = await firstOrganizationalUnitId(admin);
  assertDisposableTestAccount(email, "create a run-scoped SuperAdmin");
  const created = await admin.requestJson<{
    readonly user: { readonly id: string };
    readonly temporaryPassword: string | null;
    readonly temporaryPasswordDelivery: "ui" | "email";
  }>("/users", {
    method: "POST",
    body: JSON.stringify({
      displayName: `E2E Support Bundle ${suffix}`,
      email,
      roleKey: "ADMIN",
      organizationalUnitId,
    }),
  });
  const userId = created.user.id;

  try {
    if (created.temporaryPassword === null) {
      throw new Error(
        `[e2e] temporary password for ${email} was delivered by email ` +
          `(delivery=${created.temporaryPasswordDelivery}); expected UI delivery for example.com`,
      );
    }
    const password = generateActorPassword();
    const temporaryLoginClient = new ApiClient();
    const temporaryLogin = await withLoginRateLimitBackoff(
      () =>
        temporaryLoginClient.requestJson<{
          readonly status?: string;
          readonly passwordChangeToken?: string;
        }>("/auth/login", {
          method: "POST",
          body: JSON.stringify({ email, password: created.temporaryPassword }),
        }),
      `spec 64 ${purpose} temporary-password login`,
    );
    if (
      temporaryLogin.status !== "MUST_CHANGE_PASSWORD" ||
      temporaryLogin.passwordChangeToken === undefined
    ) {
      throw new Error(`[e2e] expected forced password change for ${email}`);
    }
    const passwordChange = new ApiClient();
    passwordChange.setBearerToken(temporaryLogin.passwordChangeToken);
    await passwordChange.requestJson("/auth/change-password", {
      method: "POST",
      body: JSON.stringify({ newPassword: password }),
    });

    await admin.requestJson(`/users/${userId}/roles`, {
      method: "POST",
      body: JSON.stringify({ roleKey: "SUPER_ADMIN" }),
    });
    const client = new ApiClient();
    await withLoginRateLimitBackoff(
      () => client.login(email, password),
      `spec 64 ${purpose} SuperAdmin login`,
    );
    return { userId, email, client };
  } catch (error) {
    try {
      await deleteRunScopedSuperAdmin(admin, userId);
    } catch (cleanupError) {
      console.error(
        `[e2e] temporary SuperAdmin cleanup also failed: ${errorMessage(cleanupError)}`,
      );
    }
    throw error;
  }
}

async function deleteRunScopedSuperAdmin(
  admin: ApiClient,
  userId: string,
): Promise<void> {
  const response = await admin.request(`/users/${userId}`, {
    method: "DELETE",
  });
  if (!response.ok && response.status !== 404) {
    throw new Error(
      `[e2e] deleting the run-scoped SuperAdmin returned HTTP ${response.status}`,
    );
  }
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

async function requestJsonWithFreshStepUp<T>(
  client: ApiClient,
  email: string,
  path: string,
  init: RequestInit,
): Promise<T> {
  return withFreshTotpCode(email, (code) => {
    const headers = new Headers(init.headers);
    headers.set("x-step-up-code", code);
    return client.requestJson<T>(path, { ...init, headers });
  });
}

async function requestWithFreshStepUp(
  client: ApiClient,
  email: string,
  path: string,
  init: RequestInit,
): Promise<Response> {
  return withFreshTotpCode(email, async (code) => {
    const headers = new Headers(init.headers);
    headers.set("x-step-up-code", code);
    const response = await client.request(path, { ...init, headers });
    if (
      !response.ok &&
      (await response.clone().text()).includes("MFA_INVALID_CODE")
    ) {
      throw new Error(
        "MFA_INVALID_CODE: support-bundle step-up code was replayed",
      );
    }
    return response;
  });
}

const supportBundlePrefetchHeaders = {
  Purpose: "prefetch",
  "Sec-Purpose": "prefetch",
  "Sec-Fetch-Mode": "no-cors",
  "Sec-Fetch-Dest": "empty",
} as const;

async function readPrefetchedSupportBundleRequests(
  client: ApiClient,
): Promise<readonly SupportBundleExportRequest[]> {
  return client.requestJson<readonly SupportBundleExportRequest[]>(
    "/support-bundle/requests",
    { headers: supportBundlePrefetchHeaders },
  );
}

async function expectSupportBundlePrefetchNotRouted(
  client: ApiClient,
  path: string,
): Promise<void> {
  const response = await client.request(path, {
    headers: supportBundlePrefetchHeaders,
  });
  expect(
    response.status,
    `prefetch GET ${path} must not route to a command`,
  ).toBe(404);
  await response.arrayBuffer();
}

async function expectSupportBundleOriginRefused(
  client: ApiClient,
  path: string,
  body: unknown,
  origin: string | null,
): Promise<void> {
  const response = await client.request(
    path,
    {
      method: "POST",
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    },
    { origin },
  );
  expect(
    response.status,
    `POST ${path} with origin ${String(origin)} must be refused`,
  ).toBe(403);
  expect(await response.json()).toMatchObject({ code: "FORBIDDEN_ORIGIN" });
}

async function waitForSupportBundleDeliveryAudit(
  client: ApiClient,
  organizationalUnitId: string,
  exportRequestId: string,
): Promise<readonly AuditLogRow[]> {
  const path =
    `/audit-logs?organizationalUnitId=${encodeURIComponent(organizationalUnitId)}` +
    "&take=100";
  const expectedActions = new Set([
    "support_bundle.export",
    "support_bundle.export_started",
    "support_bundle.export_download_started",
    "support_bundle.export_downloaded",
  ]);
  const deadline = Date.now() + 10_000;
  let matching: readonly AuditLogRow[] = [];
  do {
    const page = await client.requestJson<{
      readonly items: readonly AuditLogRow[];
    }>(path);
    matching = page.items.filter(
      (row) =>
        row.entityType === "support_bundle" && row.entityId === exportRequestId,
    );
    const actions = new Set(matching.map(({ action }) => action));
    if ([...expectedActions].every((action) => actions.has(action)))
      return matching;
    await new Promise<void>((resolve) => setTimeout(resolve, 250));
  } while (Date.now() < deadline);

  throw new Error(
    `[e2e] support-bundle lifecycle audit was incomplete for ${exportRequestId}: ` +
      matching.map(({ action }) => action).join(", "),
  );
}

test("support bundle requires independent approval and only the requester can download once", async () => {
  test.setTimeout(180_000);
  const env = readE2EEnvironment();
  const admin = new ApiClient(env.apiUrl, env.baseUrl);
  await withLoginRateLimitBackoff(
    () => admin.login(env.superAdminEmail, env.superAdminPassword),
    "spec 64 shared SuperAdmin login",
  );
  await requireE2ETargetAttestation({
    apiUrl: env.apiUrl,
    expectedTargetId: process.env.E2E_TARGET_ID?.trim(),
    expectedDatabaseFingerprint:
      process.env.E2E_TARGET_DATABASE_FINGERPRINT?.trim(),
    databaseUrl: env.databaseUrl,
    sshTunnelHost: process.env.E2E_SSH_HOST,
    sshTunnelAttested: process.env.E2E_DATABASE_TUNNEL_ATTESTED === "true",
    attestedDatabaseName: process.env.E2E_TARGET_DATABASE_NAME,
  });

  const requester = await createRunScopedSuperAdmin(admin, "requester");
  let approver: RunScopedSuperAdmin | null = null;
  try {
    approver = await createRunScopedSuperAdmin(admin, "approver");
    const requestPath = "/support-bundle/requests";
    const approvalPath = (exportRequestId: string) =>
      `${requestPath}/${encodeURIComponent(exportRequestId)}/approve`;
    const downloadPath = (exportRequestId: string) =>
      `${requestPath}/${encodeURIComponent(exportRequestId)}/download`;
    const scope = ["configuration", "recent-logs"] as const;
    const requestBody = {
      reason: "Investigate recent request-log redaction",
      scope,
    };

    const initialPrefetch = await readPrefetchedSupportBundleRequests(
      requester.client,
    );
    expect(
      initialPrefetch.some(
        ({ requestedByUserId }) => requestedByUserId === requester.userId,
      ),
    ).toBe(false);
    await expectSupportBundlePrefetchNotRouted(
      requester.client,
      "/support-bundle",
    );
    await expectSupportBundleOriginRefused(
      requester.client,
      requestPath,
      requestBody,
      null,
    );
    await expectSupportBundleOriginRefused(
      requester.client,
      requestPath,
      requestBody,
      "https://desk.example.test.attacker.invalid",
    );
    const afterRejectedRequestPrefetch =
      await readPrefetchedSupportBundleRequests(requester.client);
    expect(
      afterRejectedRequestPrefetch.some(
        ({ requestedByUserId }) => requestedByUserId === requester.userId,
      ),
    ).toBe(false);

    const requestId = `w918-request-id-canary-${randomUUID()}`;
    const health = await requester.client.request("/health", {
      headers: { "x-request-id": requestId },
    });
    expect(health.ok, `GET /health returned ${health.status}`).toBe(true);
    await health.arrayBuffer();

    const request =
      await requestJsonWithFreshStepUp<SupportBundleExportRequest>(
        requester.client,
        requester.email,
        requestPath,
        {
          method: "POST",
          body: JSON.stringify(requestBody),
        },
      );
    expect(request.status).toBe("PENDING_APPROVAL");
    expect(request.requestedByUserId).toBe(requester.userId);
    expect(request.scope).toEqual(scope);
    await expectSupportBundlePrefetchNotRouted(
      requester.client,
      approvalPath(request.id),
    );
    await expectSupportBundlePrefetchNotRouted(
      requester.client,
      downloadPath(request.id),
    );
    const pendingPrefetch = await readPrefetchedSupportBundleRequests(
      requester.client,
    );
    expect(pendingPrefetch.find(({ id }) => id === request.id)).toMatchObject({
      status: "PENDING_APPROVAL",
      approvedByUserId: null,
    });

    for (const origin of [
      null,
      "https://desk.example.test.attacker.invalid",
    ] as const) {
      await expectSupportBundleOriginRefused(
        approver.client,
        approvalPath(request.id),
        { scope },
        origin,
      );
    }
    const afterRejectedApprovalPrefetch =
      await readPrefetchedSupportBundleRequests(approver.client);
    expect(
      afterRejectedApprovalPrefetch.find(({ id }) => id === request.id),
    ).toMatchObject({
      status: "PENDING_APPROVAL",
      approvedByUserId: null,
    });

    const selfApproval = await requester.client.request(
      approvalPath(request.id),
      {
        method: "POST",
        body: JSON.stringify({ scope }),
      },
    );
    expect(selfApproval.status).toBe(403);
    expect(await selfApproval.json()).toMatchObject({
      code: "SUPPORT_BUNDLE_APPROVER_MUST_DIFFER",
    });

    const todayUtc = new Date().toISOString().slice(0, 10);
    const mismatchedScope = await approver.client.request(
      approvalPath(request.id),
      {
        method: "POST",
        body: JSON.stringify({
          scope: ["audit"],
          auditSelection: {
            fromDate: todayUtc,
            throughDate: todayUtc,
            organizationalUnitId: null,
          },
        }),
      },
    );
    expect(mismatchedScope.status).toBe(409);
    expect(await mismatchedScope.json()).toMatchObject({
      code: "SUPPORT_BUNDLE_SCOPE_MISMATCH",
    });

    const approved =
      await requestJsonWithFreshStepUp<SupportBundleExportRequest>(
        approver.client,
        approver.email,
        `/support-bundle/requests/${encodeURIComponent(request.id)}/approve`,
        {
          method: "POST",
          body: JSON.stringify({ scope }),
        },
      );
    expect(approved.status).toBe("APPROVED");
    expect(approved.approvedByUserId).toBe(approver.userId);
    const approvedPrefetch = await readPrefetchedSupportBundleRequests(
      requester.client,
    );
    expect(approvedPrefetch.find(({ id }) => id === request.id)).toMatchObject({
      status: "APPROVED",
      approvedByUserId: approver.userId,
    });
    await expectSupportBundlePrefetchNotRouted(
      requester.client,
      downloadPath(request.id),
    );
    for (const origin of [
      null,
      "https://desk.example.test.attacker.invalid",
    ] as const) {
      await expectSupportBundleOriginRefused(
        requester.client,
        downloadPath(request.id),
        undefined,
        origin,
      );
    }
    const afterRejectedDownloadPrefetch =
      await readPrefetchedSupportBundleRequests(requester.client);
    expect(
      afterRejectedDownloadPrefetch.find(({ id }) => id === request.id),
    ).toMatchObject({
      status: "APPROVED",
      approvedByUserId: approver.userId,
    });

    const otherRequesterDownload = await approver.client.request(
      downloadPath(request.id),
      {
        method: "POST",
      },
    );
    expect(otherRequesterDownload.status).toBe(403);
    expect(await otherRequesterDownload.json()).toMatchObject({
      code: "SUPPORT_BUNDLE_REQUEST_NOT_OWNED",
    });

    const bundleResponse = await requestWithFreshStepUp(
      requester.client,
      requester.email,
      `/support-bundle/requests/${encodeURIComponent(request.id)}/download`,
      { method: "POST" },
    );
    expect(bundleResponse.status).toBe(201);
    expect(
      bundleResponse.ok,
      `POST support-bundle download returned ${bundleResponse.status}`,
    ).toBe(true);
    const bundleBytes = Buffer.from(await bundleResponse.arrayBuffer());
    const archive = await JSZip.loadAsync(bundleBytes);
    const auditRows = await waitForSupportBundleDeliveryAudit(
      requester.client,
      await firstOrganizationalUnitId(admin),
      request.id,
    );
    const lifecycleActions = auditRows.map(({ action }) => action);
    expect(lifecycleActions).toEqual(
      expect.arrayContaining([
        "support_bundle.export",
        "support_bundle.export_started",
        "support_bundle.export_download_started",
        "support_bundle.export_downloaded",
      ]),
    );
    expect(lifecycleActions).not.toContain(
      "support_bundle.export_download_failed",
    );
    expect(lifecycleActions).not.toContain(
      "support_bundle.export_download_interrupted",
    );
    const delivered = auditRows.find(
      ({ action }) => action === "support_bundle.export_downloaded",
    );
    expect(delivered?.metadata).toEqual(
      expect.objectContaining({ bytes: bundleBytes.byteLength, scope }),
    );
    expect(delivered?.metadata?.durationMs).toEqual(expect.any(Number));

    const manifestFile = archive.file("manifest.json");
    expect(
      manifestFile,
      "support bundle must include its manifest",
    ).not.toBeNull();
    const manifest = JSON.parse(await manifestFile!.async("string")) as {
      readonly redactions: {
        readonly configSnapshot: {
          readonly includedSettingKeys: readonly string[];
          readonly omittedCategories: readonly string[];
        } | null;
      };
    };
    const configFile = archive.file("config-snapshot.json");
    expect(
      configFile,
      "support bundle must include the diagnostic snapshot",
    ).not.toBeNull();
    const configSnapshot = JSON.parse(await configFile!.async("string")) as {
      readonly schemaVersion: number;
      readonly settings: Readonly<Record<string, unknown>>;
      readonly inventory: Readonly<Record<string, unknown>>;
    };
    const allowedSettingKeys = [
      "private.observability.auditRetentionDays",
      "private.observability.requestLogRetentionDays",
      "private.observability.supportBundle.enabled",
      "private.observability.supportBundle.includeConfigSnapshot",
      "private.observability.supportBundle.includeRecentLogs",
      "private.observability.supportBundle.includeAuditExport",
      "private.observability.supportBundle.recentLogsMinutes",
    ];
    const allowedInventoryFields = [
      "routingRules",
      "businessHoursCalendars",
      "slaProfiles",
      "slaRules",
      "slaEscalationRules",
      "priorityMatrixRules",
      "services",
      "formVersions",
      "organizationalUnits",
      "groups",
      "responseTemplates",
      "playbooks",
    ];
    expect(Object.keys(configSnapshot).sort()).toEqual(
      ["capturedAt", "inventory", "schemaVersion", "settings"].sort(),
    );
    expect(configSnapshot.schemaVersion).toBe(2);
    expect(Object.keys(configSnapshot.settings).sort()).toEqual(
      [...allowedSettingKeys].sort(),
    );
    expect(
      Object.values(configSnapshot.settings).every(
        (value) => typeof value === "boolean" || typeof value === "number",
      ),
    ).toBe(true);
    expect(Object.keys(configSnapshot.inventory).sort()).toEqual(
      [...allowedInventoryFields].sort(),
    );
    expect(
      Object.values(configSnapshot.inventory).every(
        (value) =>
          typeof value === "number" &&
          Number.isSafeInteger(value) &&
          value >= 0,
      ),
    ).toBe(true);
    expect(manifest.redactions.configSnapshot).toMatchObject({
      includedSettingKeys: allowedSettingKeys,
      omittedCategories: expect.arrayContaining([
        "registry-secret-settings",
        "non-allowlisted-settings",
        "form-schemas-and-content",
        "response-template-bodies",
        "playbook-content",
      ]),
    });

    const logsFile = archive.file("recent-logs.jsonl");
    expect(
      logsFile,
      "support bundle must include the recent log export",
    ).not.toBeNull();
    const lines = (await logsFile!.async("string"))
      .split(/\r?\n/u)
      .filter((line) => line.length > 0)
      .map((line) => JSON.parse(line) as Record<string, unknown>);
    expect(lines).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          requestId: "[redacted]",
          context: "RequestMetrics",
        }),
      ]),
    );
    expect(JSON.stringify(lines)).not.toContain(requestId);

    const reusedDownload = await requester.client.request(
      downloadPath(request.id),
      {
        method: "POST",
      },
    );
    expect(reusedDownload.status).toBe(409);
    expect(await reusedDownload.json()).toMatchObject({
      code: "SUPPORT_BUNDLE_REQUEST_ALREADY_CONSUMED",
    });
  } finally {
    const cleanupResults = await Promise.allSettled([
      ...(approver === null
        ? []
        : [deleteRunScopedSuperAdmin(admin, approver.userId)]),
      deleteRunScopedSuperAdmin(admin, requester.userId),
    ]);
    const cleanupFailures = cleanupResults.filter(
      (result): result is PromiseRejectedResult => result.status === "rejected",
    );
    if (cleanupFailures.length > 0) {
      throw new AggregateError(
        cleanupFailures.map((result) => result.reason),
        "[e2e] failed to clean up run-scoped support-bundle SuperAdmins",
      );
    }
  }
});
