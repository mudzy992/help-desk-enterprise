import { randomUUID } from "node:crypto";
import { expect, test } from "@playwright/test";
import JSZip from "jszip";
import { generateActorPassword } from "../helpers/actor-passwords";
import { ApiClient } from "../helpers/api-client";
import { assertDisposableTestAccount } from "../helpers/disposable-account";
import { requireE2ETargetAttestation } from "../helpers/e2e-target-attestation";
import { readE2EEnvironment } from "../helpers/environment";

type CreatedUser = {
  readonly user: { readonly id: string };
  readonly temporaryPassword: string | null;
  readonly temporaryPasswordDelivery: "ui" | "email";
};

type PasswordChangeChallenge = {
  readonly status?: string;
  readonly passwordChangeToken?: string;
};

type RunScopedSuperAdmin = {
  readonly userId: string;
  readonly client: ApiClient;
};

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
  const password = generateActorPassword();
  assertDisposableTestAccount(email, "create a run-scoped SuperAdmin");

  const created = await admin.requestJson<CreatedUser>("/users", {
    method: "POST",
    body: JSON.stringify({
      displayName: `E2E Support Bundle ${suffix}`,
      email,
      roleKey: "SUPER_ADMIN",
    }),
  });

  try {
    if (created.temporaryPassword === null) {
      throw new Error(
        `[e2e] temporary password for ${email} was delivered by email; ` +
          "the reserved example.com address must use UI delivery.",
      );
    }
    const challenge = await new ApiClient().requestJson<PasswordChangeChallenge>(
      "/auth/login",
      {
        method: "POST",
        body: JSON.stringify({ email, password: created.temporaryPassword }),
      },
    );
    if (
      challenge.status !== "MUST_CHANGE_PASSWORD" ||
      challenge.passwordChangeToken === undefined
    ) {
      throw new Error(`[e2e] expected a forced password change for ${email}`);
    }
    const passwordChange = new ApiClient();
    passwordChange.setBearerToken(challenge.passwordChangeToken);
    await passwordChange.requestJson("/auth/change-password", {
      method: "POST",
      body: JSON.stringify({ newPassword: password }),
    });

    const client = new ApiClient();
    await client.login(email, password);
    return { userId: created.user.id, client };
  } catch (error) {
    try {
      await deleteRunScopedSuperAdmin(admin, created.user.id);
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
    const requestId = randomUUID();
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
          requestId,
          context: "RequestMetrics",
        }),
      ]),
    );
  } finally {
    await deleteRunScopedSuperAdmin(admin, actor.userId);
  }
});
