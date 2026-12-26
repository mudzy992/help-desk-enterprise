import { randomUUID } from "node:crypto";
import { expect, test } from "@playwright/test";
import JSZip from "jszip";
import { generateActorPassword } from "../helpers/actor-passwords";
import { ApiClient } from "../helpers/api-client";
import { assertDisposableTestAccount } from "../helpers/disposable-account";
import { requireE2ETargetAttestation } from "../helpers/e2e-target-attestation";
import { readE2EEnvironment } from "../helpers/environment";

type RunScopedSuperAdmin = {
  readonly userId: string;
  readonly client: ApiClient;
};

type OrganizationalUnitNode = {
  readonly id: string;
  readonly children?: readonly OrganizationalUnitNode[];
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
  throw new Error("[e2e] no organizational unit is available for the temporary SuperAdmin");
}

/**
 * Support-bundle frequency admission is deliberately keyed by actor. Using the
 * shared E2E SuperAdmin made this spec fail on a second CI/dispatch run inside
 * the 15-minute window. Give each run a disposable SuperAdmin so the test can
 * verify a fresh successful export without weakening the production limiter.
 */
async function createRunScopedSuperAdmin(
  admin: ApiClient,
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
    const temporaryLogin = await new ApiClient().requestJson<{
      readonly status?: string;
      readonly passwordChangeToken?: string;
    }>("/auth/login", {
      method: "POST",
      body: JSON.stringify({ email, password: created.temporaryPassword }),
    });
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
    await client.login(email, password);
    return { userId, client };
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
  const response = await admin.request(`/users/${userId}`, { method: "DELETE" });
  if (!response.ok && response.status !== 404) {
    throw new Error(
      `[e2e] deleting the run-scoped SuperAdmin returned HTTP ${response.status}`,
    );
  }
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

test("support bundle includes recent logs from the shared durable store", async () => {
  test.setTimeout(60_000);
  const env = readE2EEnvironment();
  const admin = new ApiClient(env.apiUrl, env.baseUrl);
  await admin.login(env.superAdminEmail, env.superAdminPassword);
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

  const actor = await createRunScopedSuperAdmin(admin);
  try {
    const requestId = `w917-request-id-canary-${randomUUID()}`;
    const health = await actor.client.request("/health", {
      headers: { "x-request-id": requestId },
    });
    expect(health.ok, `GET /health returned ${health.status}`).toBe(true);
    await health.arrayBuffer();

    const bundleResponse = await actor.client.request("/support-bundle");
    expect(
      bundleResponse.ok,
      `GET /support-bundle returned ${bundleResponse.status}`,
    ).toBe(true);
    const archive = await JSZip.loadAsync(
      Buffer.from(await bundleResponse.arrayBuffer()),
    );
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
  } finally {
    await deleteRunScopedSuperAdmin(admin, actor.userId);
  }
});
