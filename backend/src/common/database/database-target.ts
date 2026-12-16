import { createHash } from 'node:crypto';

export type DatabaseTarget = Readonly<{ host: string; port: string; database: string }>;

/** Parse only non-secret database coordinates from a PostgreSQL URL. */
export function parseDatabaseTarget(connectionString: string): DatabaseTarget {
  let url: URL;
  try {
    url = new URL(connectionString);
  } catch {
    throw new Error('DATABASE_TARGET_URL_INVALID');
  }
  if (url.protocol !== 'postgres:' && url.protocol !== 'postgresql:') {
    throw new Error('DATABASE_TARGET_URL_INVALID');
  }
  let database: string;
  try {
    database = decodeURIComponent(url.pathname.replace(/^\//u, '')).trim();
  } catch {
    throw new Error('DATABASE_TARGET_URL_INVALID');
  }
  const host = url.hostname.trim().toLowerCase();
  if (host.length === 0 || database.length === 0) throw new Error('DATABASE_TARGET_URL_INCOMPLETE');
  return { host, port: url.port.length > 0 ? url.port : '5432', database };
}

/** Fingerprint a database target without including credentials or URL parameters. */
export function fingerprintDatabaseTarget(target: DatabaseTarget): string {
  return createHash('sha256')
    .update(`${target.host}:${target.port}/${target.database}`)
    .digest('hex')
    .slice(0, 12);
}
