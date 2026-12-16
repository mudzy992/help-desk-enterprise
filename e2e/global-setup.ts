import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import dotenv from 'dotenv';
import path from 'node:path';
import { ApiClient } from './helpers/api-client';
import { ensureInstall } from './helpers/ensure-install';
import { readE2EEnvironment } from './helpers/environment';
import { loginWithRateLimitBackoff } from './helpers/login-with-backoff';
import { provisionTestActors } from './helpers/provision-test-actors';
import { resetSuperAdminMfa } from './helpers/reset-super-admin-mfa';
import {
  clearActiveAnnouncements,
  withdrawPublishedE2eAnnouncements,
} from './helpers/dismiss-announcements';
import { stopRunningTimer } from './helpers/time-tracking';
import { assertCaptchaOff } from './helpers/assert-captcha-off';
import { waitForStack } from './helpers/wait-for-stack';
import { applyOutboundEmailGate } from './helpers/outbound-email-gate';
import { requireE2ETargetAttestation } from './helpers/e2e-target-attestation';

dotenv.config({ path: path.resolve(__dirname, '.env') });

export default async function globalSetup(): Promise<void> {
  // One scratch directory per run; both journals are restored in global teardown.
  const journalDirectory = mkdtempSync(path.join(tmpdir(), 'e2e-state-'));
  process.env.E2E_FORMS_RECOVERY_JOURNAL = path.join(journalDirectory, 'snapshot.json');
  process.env.E2E_EMAIL_GATE_JOURNAL = path.join(journalDirectory, 'outbound-email.json');
  await waitForStack();
  const env = readE2EEnvironment();
  const attestation = await requireE2ETargetAttestation({
    apiUrl: env.apiUrl,
    expectedTargetId: process.env.E2E_TARGET_ID?.trim(),
    expectedDatabaseFingerprint: process.env.E2E_TARGET_DATABASE_FINGERPRINT?.trim(),
    databaseUrl: env.databaseUrl,
    sshTunnelHost: process.env.E2E_SSH_HOST,
    sshTunnelAttested: process.env.E2E_DATABASE_TUNNEL_ATTESTED === 'true',
    attestedDatabaseName: process.env.E2E_TARGET_DATABASE_NAME,
  });
  console.log(`[e2e] verified disposable target ${attestation.targetId} (${attestation.environment}, ${attestation.databaseFingerprint})`);
  await assertCaptchaOff();
  const api = new ApiClient();
  await ensureInstall(api);
  // Paket 2.1: optional MFA reset; one super-admin login feeds provisioning and cleanup.
  await resetSuperAdminMfa();
  await loginWithRateLimitBackoff(api, env.superAdminEmail, env.superAdminPassword);
  await provisionTestActors(api);
  await prepareActorSessions(api);
  // After the actors exist, before the first spec: a pull-request smoke run must
  // not spend the provider's daily e-mail quota (specs 01/02/03 create tickets).
  await applyOutboundEmailGate(api);
}

/**
 * One API login per actor (TOTP replay budget). Super admin withdraws stray E2E
 * najave; every actor clears inbox modals and stops a leftover timer.
 */
async function prepareActorSessions(adminApi: ApiClient): Promise<void> {
  const env = readE2EEnvironment();
  const accounts = [
    { email: env.superAdminEmail, password: env.superAdminPassword, isSuperAdmin: true },
    { email: env.agentEmail, password: env.agentPassword, isSuperAdmin: false },
    { email: env.userEmail, password: env.userPassword, isSuperAdmin: false },
  ];
  for (const account of accounts) {
    const client = account.isSuperAdmin && adminApi.hasSession() ? adminApi : new ApiClient();
    try {
      if (!client.hasSession()) {
        await loginWithRateLimitBackoff(client, account.email, account.password);
      }
      if (account.isSuperAdmin) {
        await withdrawPublishedE2eAnnouncements(client);
      }
      await clearActiveAnnouncements(client);
      const stopped = await stopRunningTimer(client);
      if (stopped !== null) {
        console.warn(
          `[e2e] stopped a timer left on ${stopped.ticketNumber} by an earlier run (actor: ${account.email}).`,
        );
      }
    } catch (error) {
      console.warn(
        `[e2e] could not prepare session for ${account.email}: ${
          error instanceof Error ? error.message : String(error)
        }`,
      );
    }
  }
}
