import { createHash } from 'node:crypto';

export type CliManifestJsonValue =
  | null
  | boolean
  | number
  | string
  | readonly CliManifestJsonValue[]
  | { readonly [key: string]: CliManifestJsonValue };

export const cliManifestDigestPattern = /^[a-f0-9]{64}$/u;
export const cliManifestMaxBytes = 4 * 1024 * 1024;

function compareCodeUnits(left: string, right: string): number {
  if (left === right) return 0;
  return left < right ? -1 : 1;
}

function canonicalize(value: unknown, ancestors: Set<object>): CliManifestJsonValue {
  if (value === null || typeof value === 'string' || typeof value === 'boolean') return value;
  if (typeof value === 'number') {
    if (!Number.isFinite(value)) throw new Error('CLI_MANIFEST_NUMBER_INVALID');
    return value;
  }
  if (Array.isArray(value)) {
    if (ancestors.has(value)) throw new Error('CLI_MANIFEST_CYCLE');
    ancestors.add(value);
    const canonical = value.map((item) => canonicalize(item, ancestors));
    ancestors.delete(value);
    return canonical;
  }
  if (typeof value !== 'object' || value === undefined) throw new Error('CLI_MANIFEST_VALUE_INVALID');

  const prototype = Object.getPrototypeOf(value);
  if (prototype !== Object.prototype && prototype !== null) throw new Error('CLI_MANIFEST_OBJECT_INVALID');
  if (ancestors.has(value)) throw new Error('CLI_MANIFEST_CYCLE');
  ancestors.add(value);
  const canonical: Record<string, CliManifestJsonValue> = {};
  for (const key of Object.keys(value).sort(compareCodeUnits)) {
    const item = (value as Record<string, unknown>)[key];
    if (item === undefined) throw new Error('CLI_MANIFEST_UNDEFINED_FIELD');
    canonical[key] = canonicalize(item, ancestors);
  }
  ancestors.delete(value);
  return canonical;
}

/** Stable JSON for a caller-filtered CLI manifest; callers must exclude secrets and direct identifiers. */
export function canonicalizeCliManifest(value: unknown): string {
  const canonical = JSON.stringify(canonicalize(value, new Set()));
  if (Buffer.byteLength(canonical, 'utf8') > cliManifestMaxBytes) throw new Error('CLI_MANIFEST_TOO_LARGE');
  return canonical;
}

/** SHA-256 over canonical JSON; callers persist only this digest, never the input. */
export function computeCliManifestDigest(value: unknown): string {
  return createHash('sha256').update(canonicalizeCliManifest(value), 'utf8').digest('hex');
}

export function assertCliManifestDigest(value: unknown): asserts value is string {
  if (typeof value !== 'string' || !cliManifestDigestPattern.test(value)) {
    throw new Error('CLI_MANIFEST_DIGEST_INVALID');
  }
}
