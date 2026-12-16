import { requireE2ETargetAttestation } from '../helpers/e2e-target-attestation';
import { readE2EEnvironment } from '../helpers/environment';
import { waitForStack } from '../helpers/wait-for-stack';

/*
  F6 — wait for the stack and prove its disposable target before the wizard specs
  can mutate it. The shared setup (`e2e/global-setup.ts`) is deliberately not
  reused: it calls `ensureInstall`, which would complete the installation through
  the API before any spec runs and make the wizard specs pass by construction.
*/
export default async function globalSetup(): Promise<void> {
  await waitForStack();
  const env = readE2EEnvironment();
  const attestation = await requireE2ETargetAttestation({
    apiUrl: env.apiUrl,
    expectedTargetId: process.env.E2E_TARGET_ID?.trim(),
    expectedDatabaseFingerprint: process.env.E2E_TARGET_DATABASE_FINGERPRINT?.trim(),
  });
  console.log(`[e2e] verified disposable target ${attestation.targetId} (${attestation.environment}, ${attestation.databaseFingerprint})`);
}
