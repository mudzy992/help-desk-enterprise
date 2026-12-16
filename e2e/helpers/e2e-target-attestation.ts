import { createHash } from 'node:crypto';

export type E2ETargetAttestation = Readonly<{
  readonly disposable: true;
  readonly targetId: string;
  readonly environment: 'development' | 'staging' | 'test';
  readonly databaseFingerprint: string;
  readonly databaseName: string;
}>;

const targetIdPattern = /^e2e-[a-zA-Z0-9][a-zA-Z0-9._-]{7,59}$/u;
const fingerprintPattern = /^[a-f0-9]{12}$/iu;

function databaseTarget(connectionString: string): { host: string; port: string; database: string } {
  const url = new URL(connectionString);
  if (url.protocol !== 'postgres:' && url.protocol !== 'postgresql:') {
    throw new Error('E2E_DATABASE_URL_INVALID');
  }
  let database: string;
  try {
    database = decodeURIComponent(url.pathname.replace(/^\//u, '')).trim();
  } catch {
    throw new Error('E2E_DATABASE_URL_INVALID');
  }
  const host = url.hostname.trim().toLowerCase();
  if (host.length === 0 || database.length === 0) throw new Error('E2E_DATABASE_URL_INVALID');
  return { host, port: url.port || '5432', database };
}

function fingerprintDatabaseTarget(target: { host: string; port: string; database: string }): string {
  return createHash('sha256')
    .update(`${target.host}:${target.port}/${target.database}`)
    .digest('hex')
    .slice(0, 12);
}

/** Validate safe server evidence against the repository's explicit target pin. */
export function validateE2ETargetAttestation(
  value: unknown,
  expected: {
    readonly targetId: string | undefined;
    readonly databaseFingerprint: string | undefined;
    readonly databaseUrl?: string | null;
    readonly sshTunnelHost?: string | undefined;
    readonly sshTunnelAttested?: boolean;
    readonly attestedDatabaseName?: string | null;
  },
): E2ETargetAttestation {
  if (expected.targetId === undefined || !targetIdPattern.test(expected.targetId.trim())) {
    throw new Error('E2E_TARGET_ID_REQUIRED');
  }
  const expectedFingerprint = expected.databaseFingerprint?.trim().toLowerCase() ?? '';
  if (!fingerprintPattern.test(expectedFingerprint)) throw new Error('E2E_TARGET_DATABASE_FINGERPRINT_REQUIRED');
  if (value === null || typeof value !== 'object') throw new Error('E2E_TARGET_ATTESTATION_INVALID');
  const candidate = value as Record<string, unknown>;
  if (
    candidate.disposable !== true ||
    typeof candidate.targetId !== 'string' ||
    !targetIdPattern.test(candidate.targetId) ||
    !['development', 'staging', 'test'].includes(String(candidate.environment)) ||
    typeof candidate.databaseFingerprint !== 'string' ||
    !fingerprintPattern.test(candidate.databaseFingerprint) ||
    typeof candidate.databaseName !== 'string' ||
    candidate.databaseName.trim().length === 0 ||
    candidate.databaseName.length > 128
  ) {
    throw new Error('E2E_TARGET_ATTESTATION_INVALID');
  }
  if (candidate.targetId !== expected.targetId.trim()) throw new Error('E2E_TARGET_ID_MISMATCH');
  if (candidate.databaseFingerprint.toLowerCase() !== expectedFingerprint) {
    throw new Error('E2E_TARGET_DATABASE_FINGERPRINT_MISMATCH');
  }

  if (expected.databaseUrl?.trim()) {
    let target: { host: string; port: string; database: string };
    try {
      target = databaseTarget(expected.databaseUrl);
    } catch {
      throw new Error('E2E_DATABASE_URL_INVALID');
    }
    if (target.database !== candidate.databaseName) throw new Error('E2E_DATABASE_NAME_MISMATCH');
    const isLoopback = ['localhost', '127.0.0.1', '::1', '[::1]'].includes(target.host);
    const usesDeclaredSshTunnel =
      isLoopback &&
      target.port === '15432' &&
      expected.sshTunnelAttested === true &&
      Boolean(expected.sshTunnelHost?.trim()) &&
      expected.attestedDatabaseName === candidate.databaseName &&
      target.database === candidate.databaseName;
    if (!usesDeclaredSshTunnel && fingerprintDatabaseTarget(target) !== expectedFingerprint) {
      throw new Error('E2E_DATABASE_TARGET_MISMATCH');
    }
  }

  return {
    disposable: true,
    targetId: candidate.targetId,
    environment: candidate.environment as E2ETargetAttestation['environment'],
    databaseFingerprint: candidate.databaseFingerprint.toLowerCase(),
    databaseName: candidate.databaseName,
  };
}

/** Fetch the API's positive-only endpoint and fail closed before any E2E mutation. */
export async function requireE2ETargetAttestation(input: {
  readonly apiUrl: string;
  readonly expectedTargetId: string | undefined;
  readonly expectedDatabaseFingerprint: string | undefined;
  readonly databaseUrl?: string | null;
  readonly sshTunnelHost?: string | undefined;
  readonly sshTunnelAttested?: boolean;
  readonly attestedDatabaseName?: string | null;
  readonly fetcher?: typeof fetch;
}): Promise<E2ETargetAttestation> {
  let response: Response;
  try {
    response = await (input.fetcher ?? fetch)(`${input.apiUrl.replace(/\/$/u, '')}/health/e2e-target`, {
      signal: AbortSignal.timeout(10_000),
      headers: { accept: 'application/json' },
    });
  } catch {
    throw new Error('E2E_TARGET_ATTESTATION_UNAVAILABLE');
  }
  if (response.status !== 200) throw new Error(`E2E_TARGET_ATTESTATION_UNAVAILABLE:${response.status}`);
  let body: unknown;
  try {
    body = await response.json();
  } catch {
    throw new Error('E2E_TARGET_ATTESTATION_INVALID');
  }
  return validateE2ETargetAttestation(body, {
    targetId: input.expectedTargetId,
    databaseFingerprint: input.expectedDatabaseFingerprint,
    databaseUrl: input.databaseUrl,
    sshTunnelHost: input.sshTunnelHost,
    sshTunnelAttested: input.sshTunnelAttested,
    attestedDatabaseName: input.attestedDatabaseName,
  });
}
