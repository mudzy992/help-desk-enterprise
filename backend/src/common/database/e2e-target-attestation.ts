import { fingerprintDatabaseTarget, parseDatabaseTarget } from './database-target';

export const e2eTargetEnvironments = ['development', 'staging', 'test'] as const;
export type E2ETargetEnvironment = (typeof e2eTargetEnvironments)[number];

export type E2ETargetAttestation = Readonly<{
  readonly disposable: true;
  readonly targetId: string;
  readonly environment: E2ETargetEnvironment;
  readonly databaseFingerprint: string;
  readonly databaseName: string;
}>;

const targetIdPattern = /^e2e-[a-zA-Z0-9][a-zA-Z0-9._-]{7,59}$/u;
const fingerprintPattern = /^[a-f0-9]{12}$/iu;

/**
 * Return an attestation only when the deployment declares a non-production,
 * disposable E2E target and its fingerprint matches DATABASE_URL, or a runner's
 * verified fixed SSH forward matches the API-attested target pins. No hostname,
 * credential, or URL query parameter is returned to callers.
 */
export function readE2ETargetAttestation(
  env: NodeJS.ProcessEnv = process.env,
): E2ETargetAttestation | null {
  const rawEnvironment = env.DEPLOYMENT_ENV?.trim().toLowerCase();
  if (rawEnvironment === undefined || !(e2eTargetEnvironments as readonly string[]).includes(rawEnvironment)) {
    return null;
  }
  if (env.E2E_TARGET_DISPOSABLE !== 'true') return null;
  const targetId = env.E2E_TARGET_ID?.trim() ?? '';
  if (!targetIdPattern.test(targetId)) return null;
  const connectionString = env.DATABASE_URL?.trim();
  if (!connectionString) return null;
  let target: ReturnType<typeof parseDatabaseTarget>;
  try {
    target = parseDatabaseTarget(connectionString);
  } catch {
    return null;
  }
  const actualFingerprint = fingerprintDatabaseTarget(target);
  const declaredFingerprint = env.E2E_TARGET_DATABASE_FINGERPRINT?.trim().toLowerCase() ?? '';
  if (!fingerprintPattern.test(declaredFingerprint)) return null;

  // Runner-side actor provisioning may use the workflow's local SSH forward.
  // A loopback URL is never treated as a direct fingerprint match: it is
  // accepted only when the attestation step has verified the API pin, the SSH
  // tunnel step succeeded, the port is the fixed forward, and the database name
  // still matches the API's positive-only attestation.
  const isLoopback = ['localhost', '127.0.0.1', '::1', '[::1]'].includes(target.host);
  const isForwardedTunnel = isLoopback && target.port === '15432';
  const tunnelMatches = isForwardedTunnel &&
    env.E2E_DATABASE_TUNNEL_ATTESTED === 'true' &&
    Boolean(env.E2E_SSH_HOST?.trim()) &&
    env.E2E_TARGET_DATABASE_NAME?.trim() === target.database &&
    env.E2E_EXPECTED_TARGET_ID?.trim() === targetId &&
    env.E2E_EXPECTED_TARGET_FINGERPRINT?.trim().toLowerCase() === declaredFingerprint;
  if (isForwardedTunnel ? !tunnelMatches : declaredFingerprint !== actualFingerprint) return null;
  return {
    disposable: true,
    targetId,
    environment: rawEnvironment as E2ETargetEnvironment,
    databaseFingerprint: declaredFingerprint,
    databaseName: target.database,
  };
}
