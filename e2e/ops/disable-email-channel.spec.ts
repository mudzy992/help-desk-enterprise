import { test, expect } from '@playwright/test';
import { ApiClient, ApiRequestError } from '../helpers/api-client';
import { readE2EEnvironment } from '../helpers/environment';
import { loginWithRateLimitBackoff } from '../helpers/login-with-backoff';
import { requireE2ETargetAttestation } from '../helpers/e2e-target-attestation';

test('disable outbound email channel on the explicitly attested E2E target', async () => {
  const env = readE2EEnvironment();
  const attestation = await requireE2ETargetAttestation({
    apiUrl: env.apiUrl,
    expectedTargetId: process.env.E2E_TARGET_ID,
    expectedDatabaseFingerprint: process.env.E2E_TARGET_DATABASE_FINGERPRINT,
  });
  console.log(
    `[operator] verified target ${attestation.targetId} (${attestation.environment}, ${attestation.databaseFingerprint})`,
  );

  const api = new ApiClient(env.apiUrl, env.baseUrl);
  await loginWithRateLimitBackoff(api, env.superAdminEmail, env.superAdminPassword);

  type Setting = { readonly key: string; readonly value: unknown };
  const readValue = async (): Promise<boolean> => {
    const settings = await api.requestJson<readonly Setting[]>('/settings');
    const setting = settings.find((entry) => entry.key === 'private.notifications.email.enabled');
    if (typeof setting?.value !== 'boolean') {
      throw new Error('Could not safely read private.notifications.email.enabled as a boolean');
    }
    return setting.value;
  };

  const before = await readValue();
  if (before) {
    await api.requestJson('/settings/batch', {
      method: 'PUT',
      body: JSON.stringify({
        entries: [{ key: 'private.notifications.email.enabled', value: false }],
        reason: 'Operator-approved configuration recovery: disable outbound email before capturing a fresh config version',
      }),
    });
  }
  const after = await readValue();
  expect(after).toBe(false);
  console.log(`[operator] private.notifications.email.enabled: ${String(before)} -> ${String(after)}`);
});

test.afterEach(async ({}, testInfo) => {
  const error = testInfo.error;
  if (error instanceof ApiRequestError) {
    const requestId = error.message.match(/"requestId"\s*:\s*"([^"]+)"/)?.[1] ?? 'not returned';
    console.error(`[operator] API refusal: status=${error.status} code=${error.code} requestId=${requestId}`);
  }
});
