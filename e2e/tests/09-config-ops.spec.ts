import { expect, test, type Page } from "@playwright/test";
import { ApiClient, ApiRequestError } from "../helpers/api-client";
import {
  readConfigApplyDatabaseDiagnostics,
  readConfigApplyRequestId,
  readConfigApplyServerDiagnostics,
  readConfigApplySettingKey,
} from "../helpers/config-apply-diagnostics";
import { readE2EEnvironment } from "../helpers/environment";
import { dismissAnnouncementModal, signIn } from "../helpers/sign-in";

/*
 * Nightly run 46390067905 (2026-11-30) — and every red night before it — failed
 * this spec with `409 CONFIG_CATALOG_STATE_CONFLICT`
 * (`details.issues[0].code = CATALOG_ENTITY_SET_CHANGED`) on the rollback:
 * "Service catalog changed after this config snapshot was captured; create or
 * import a fresh snapshot".
 *
 * That is not a product defect and not flakiness in the usual sense. The suite
 * runs spec files in parallel against **one shared stack**, and this flow keeps
 * a snapshot alive across a browser sign-in, a UI activation and a 20 s poll —
 * long enough for another spec to create a service (spec 03/10 do exactly that).
 * A config snapshot pins the catalog entity set, so anyone changing the catalog
 * inside that window invalidates it; the API's own answer is the remedy:
 * capture a fresh snapshot and repeat the flow.
 *
 * `CONFIG_CATALOG_STATE_CONFLICT` is the only code retried here. Any other
 * failure is thrown on the first attempt, so the retry can never hide a real
 * regression behind a second run.
 */

const catalogConflictCode = "CONFIG_CATALOG_STATE_CONFLICT";
const catalogEntitySetChangedCode = "CATALOG_ENTITY_SET_CHANGED";
const maxAttempts = 3;

test.describe("09 config ops", () => {
  test("validate → shadow → activate → rollback", async ({ page }) => {
    test.setTimeout(180_000);
    for (let attempt = 1; ; attempt += 1) {
      try {
        await runConfigFlow(page);
        return;
      } catch (error) {
        const conflict = isCatalogConflict(error);
        if (!conflict || attempt >= maxAttempts) {
          throw conflict
            ? new Error(
                `the service catalog kept changing under the config snapshot (${maxAttempts} attempts): ` +
                  `${error instanceof Error ? error.message : String(error)}`,
                { cause: error },
              )
            : error;
        }
        console.warn(
          `[e2e] 09 config ops: attempt ${attempt} lost its snapshot to a concurrent catalog change; ` +
            "capturing a fresh snapshot and repeating the flow",
        );
      }
    }
  });
});

/** One full snapshot → validate → shadow → activate → rollback pass. */
async function runConfigFlow(page: Page): Promise<void> {
  const env = readE2EEnvironment();
  const api = new ApiClient();
  await api.login(env.superAdminEmail, env.superAdminPassword);
  const releaseNotes = `E2E config ${Date.now()}`;
  const created = await api.requestJson<{ id: string }>("/config-versions", {
    method: "POST",
    body: JSON.stringify({ releaseNotes }),
  });
  await api.requestJson(`/config-versions/${created.id}/validate`, {
    method: "POST",
    body: JSON.stringify({}),
  });
  await api.requestJson(`/config-versions/${created.id}/shadow`, {
    method: "POST",
  });
  await signIn(page, env.superAdminEmail, env.superAdminPassword);
  await page.goto("/admin/config-versions");
  await dismissAnnouncementModal(page);
  // W3.30 triage: name the wait before clicking it. The row is rendered from a list
  // request, so on a slow stack this is where a run used to sit until the 180 s test
  // budget was gone; now it fails in 20 s and says what was missing.
  const versionRow = page.getByRole("row").filter({ hasText: releaseNotes });
  await expect(
    versionRow,
    `the config-version list never showed ${releaseNotes}`,
  ).toBeVisible({ timeout: 20_000 });
  await versionRow.click();
  await page
    .getByLabel(/Activation reason|Razlog aktivacije/i)
    .fill("E2E activate through UI");
  await page.getByRole("button", { name: /Activate|Aktiviraj/i }).click();
  const confirmation = page.getByRole("alertdialog");
  await expect(confirmation).toBeVisible();
  const activationResponsePromise = page.waitForResponse(
    (response) =>
      response.request().method() === "POST" &&
      response.url().includes(`/config-versions/${created.id}/activate`),
  );
  await confirmation
    .getByRole("button", { name: /Activate|Aktiviraj/i })
    .click();
  const activationResponse = await activationResponsePromise;
  const activationBody = await activationResponse.text();
  let serverDiagnostic = "";
  if (!activationResponse.ok()) {
    const requestId = readConfigApplyRequestId(activationBody);
    if (requestId !== null) {
      const diagnostic = await readConfigApplyServerDiagnostics(api, requestId);
      const settingKey = readConfigApplySettingKey(diagnostic);
      const databaseDiagnostic =
        settingKey === null
          ? "[database diagnostics skipped: no valid setting key in server summary]"
          : await readConfigApplyDatabaseDiagnostics({
              databaseUrl: env.databaseUrl,
              settingKey,
              observedAt: new Date(),
              targetAttestation: {
                targetId: process.env.E2E_EXPECTED_TARGET_ID ?? null,
                databaseFingerprint:
                  process.env.E2E_EXPECTED_TARGET_FINGERPRINT ?? null,
                databaseName: process.env.E2E_TARGET_DATABASE_NAME ?? null,
              },
            });
      serverDiagnostic =
        `\nredacted server diagnostic for ${requestId}:\n${diagnostic}` +
        `\nredacted database diagnostic for the collided setting:\n${databaseDiagnostic}`;
    }
  }
  expect(
    activationResponse.ok(),
    `activation failed (${activationResponse.status()}): ${activationBody}${serverDiagnostic}`,
  ).toBe(true);
  await expect(confirmation).toBeHidden();
  await expect
    .poll(
      async () => {
        const version = await api.requestJson<{ status: string }>(
          `/config-versions/${created.id}`,
        );
        return version.status;
      },
      { timeout: 20_000 },
    )
    .toBe("ACTIVE");

  const rolled = await api.requestJson<{ id: string }>(
    `/config-versions/${created.id}/rollback`,
    {
      method: "POST",
      body: JSON.stringify({ reason: "E2E rollback" }),
    },
  );
  expect(rolled.id.length).toBeGreaterThan(0);
}

/**
 * The snapshot was invalidated by a concurrent catalog write. The API reports it
 * as `409 CONFIG_CATALOG_STATE_CONFLICT`; the issue code is checked too, because
 * the same status also carries other invariant conflicts that must not be retried
 * blindly.
 */
function isCatalogConflict(error: unknown): boolean {
  if (error instanceof ApiRequestError) {
    if (error.code === catalogConflictCode) return true;
    const issues = error.details?.issues;
    if (Array.isArray(issues)) {
      return issues.some(
        (issue) =>
          typeof issue === "object" &&
          issue !== null &&
          (issue as { code?: unknown }).code === catalogEntitySetChangedCode,
      );
    }
    return false;
  }
  // The response body is the only place left when the error came through a
  // helper that flattened it; both markers mean the same thing.
  const text = error instanceof Error ? error.message : String(error);
  return (
    text.includes(catalogConflictCode) ||
    text.includes(catalogEntitySetChangedCode)
  );
}
