import { createHash, createHmac, timingSafeEqual } from 'node:crypto';
import {
  configPackageIdentityFormatVersion,
  configPackageSupportedFormatVersions,
} from './config-package.constants';
import type { ConfigPackageHeader, ConfigPackageSignatureState, PortableConfig } from './config-package.types';

/** JSON with object keys sorted at every level, so the checksum is stable. */
export function canonicalJson(value: unknown): string {
  if (value === null || typeof value !== 'object') {
    return JSON.stringify(value);
  }
  if (Array.isArray(value)) {
    return `[${value.map((item) => canonicalJson(item === undefined ? null : item)).join(',')}]`;
  }
  const entries = Object.entries(value as Record<string, unknown>)
    .filter(([, item]) => item !== undefined)
    .sort(([left], [right]) => (left < right ? -1 : left > right ? 1 : 0));
  return `{${entries.map(([key, item]) => `${JSON.stringify(key)}:${canonicalJson(item)}`).join(',')}}`;
}

/**
 * The header as it is fed to the checksum.
 *
 * W3.65: `packageId` and `signatureKeyId` exist only from format 2 on. A v1 file is
 * checksummed over exactly the seven fields it was exported with, so old packages keep
 * verifying **and** a v2 package cannot be re-labelled v1 to drop its identity: the
 * checksum of a v1 header will not match a document that carries the extra fields.
 */
export function configPackageChecksumHeader(
  header: ConfigPackageHeader,
): Record<string, unknown> {
  const base: Record<string, unknown> = {
    format: header.format,
    formatVersion: header.formatVersion,
    appVersion: header.appVersion,
    sourceEnvironment: header.sourceEnvironment,
    sourceVersion: header.sourceVersion,
    exportedAt: header.exportedAt,
    includesEnvironmentBound: header.includesEnvironmentBound,
  };
  if (header.formatVersion < configPackageIdentityFormatVersion) return base;
  return { ...base, packageId: header.packageId ?? '', signatureKeyId: header.signatureKeyId ?? null };
}

export function computeConfigPackageChecksum(header: ConfigPackageHeader, content: PortableConfig): string {
  return createHash('sha256')
    .update(canonicalJson({ header: configPackageChecksumHeader(header), content }), 'utf8')
    .digest('hex');
}

export function signConfigPackageChecksum(checksum: string, key: string): string {
  return createHmac('sha256', key).update(checksum, 'utf8').digest('hex');
}

/** Compare two hex HMACs without leaking position-by-position timing. */
function equalSignature(expectedHex: string, actualHex: string): boolean {
  const expected = Buffer.from(expectedHex, 'hex');
  const actual = Buffer.from(actualHex, 'hex');
  return actual.length === expected.length && timingSafeEqual(actual, expected);
}

export function verifyConfigPackageSignature(
  checksum: string,
  signature: string | null,
  key: string | null,
): ConfigPackageSignatureState {
  if (signature === null) return 'unsigned';
  if (key === null) return 'no_key';
  return equalSignature(signConfigPackageChecksum(checksum, key), signature) ? 'valid' : 'invalid';
}

/* ------------------------------------------------------------------------------------
 * W3.65 (`BA-config-versioning-13`): a key ring, not a single shared secret.
 *
 * An HMAC only proves that whoever built the file knows the key; with one process-wide
 * key it proves nothing about *who* that was, and rotating it invalidated every package
 * still in flight. The package now names the key that signed it (`signatureKeyId`) and
 * the server verifies against a ring of trusted keys, so rotation means "add the new
 * key, make it active, keep the old one until its packages are consumed".
 * ---------------------------------------------------------------------------------- */

/** One trusted key. `keyId` is what travels in the package header. */
export type ConfigPackageSigningKey = {
  readonly keyId: string;
  readonly secret: string;
};

export type ConfigPackageSigningKeyRing = {
  /** Key new exports are signed with; null when no active key can be determined. */
  readonly activeKeyId: string | null;
  readonly keys: readonly ConfigPackageSigningKey[];
  find(keyId: string): ConfigPackageSigningKey | undefined;
};

export type ConfigPackageSignatureVerification = {
  readonly state: ConfigPackageSignatureState;
  /** Key that produced the signature (verified or claimed); null when unnamed. */
  readonly keyId: string | null;
};

/** Key ids are operator-chosen labels: lowercase, short, no separator ambiguity. */
export const configPackageSigningKeyIdPattern = /^[a-z0-9][a-z0-9._-]{0,31}$/u;
/** `CONFIG_PACKAGE_SIGNING_KEYS` = `id:secret,id:secret`. */
export const configPackageSigningKeysVariable = 'CONFIG_PACKAGE_SIGNING_KEYS';
export const configPackageSigningActiveKeyIdVariable = 'CONFIG_PACKAGE_SIGNING_ACTIVE_KEY_ID';
/** Pre-W3.65 single key; still honoured, still trusted during a rotation. */
export const configPackageLegacySigningKeyVariable = 'CONFIG_PACKAGE_SIGNING_KEY';
/** Key id given to the legacy single-key variable so it can be named in a package. */
export const configPackageLegacyKeyId = 'legacy';
/** A secret shorter than this is not a secret; it is a typo. */
const minimumSecretLength = 32;

function isUsableSecret(value: string): boolean {
  return value.trim().length >= minimumSecretLength;
}

/**
 * Parse the ring from the environment.
 *
 * Returns null when **no** key is configured (the unsigned-import path), never a
 * partially built ring: an entry that cannot be parsed is dropped rather than
 * silently reducing the number of keys that can verify a package. `activeKeyId` is
 * null when `…_ACTIVE_KEY_ID` names a key that is not in the ring — exports then
 * refuse to sign instead of falling back to a key the operator meant to retire.
 */
export function readConfigPackageSigningKeyRing(
  environment: NodeJS.ProcessEnv = process.env,
): ConfigPackageSigningKeyRing | null {
  const keys: ConfigPackageSigningKey[] = [];
  const seen = new Set<string>();
  const add = (keyId: string, secret: string): void => {
    if (seen.has(keyId)) return;
    seen.add(keyId);
    keys.push({ keyId, secret });
  };
  const raw = environment[configPackageSigningKeysVariable]?.trim() ?? '';
  for (const entry of raw === '' ? [] : raw.split(',')) {
    const separator = entry.indexOf(':');
    if (separator <= 0) continue;
    const keyId = entry.slice(0, separator).trim();
    const secret = entry.slice(separator + 1).trim();
    if (!configPackageSigningKeyIdPattern.test(keyId) || !isUsableSecret(secret)) continue;
    add(keyId, secret);
  }
  const legacy = environment[configPackageLegacySigningKeyVariable]?.trim() ?? '';
  if (isUsableSecret(legacy)) add(configPackageLegacyKeyId, legacy);
  if (keys.length === 0) return null;
  const requestedKeyId = environment[configPackageSigningActiveKeyIdVariable]?.trim() ?? '';
  const activeKeyId =
    requestedKeyId === ''
      ? legacy !== '' && isUsableSecret(legacy)
        ? configPackageLegacyKeyId
        : keys.length === 1
          ? keys[0]!.keyId
          : null
      : seen.has(requestedKeyId)
        ? requestedKeyId
        : null;
  return {
    activeKeyId,
    keys: Object.freeze(keys.map((key) => Object.freeze({ ...key }))),
    find: (keyId: string) => keys.find((key) => key.keyId === keyId),
  };
}

/**
 * Verify a package signature against the ring.
 *
 * - unsigned signature → `unsigned` (the caller decides whether that is importable);
 * - named key unknown here → `unknown_key`, **not** `invalid`: "signed by a key this
 *   installation does not trust" is a different operational answer from "the bytes
 *   do not match", and only the first one is fixed by adding a key;
 * - unnamed (v1) → try every trusted key, report the one that matched.
 */
export function verifyConfigPackageSignatureWithRing(
  checksum: string,
  signature: string | null,
  signatureKeyId: string | null,
  ring: ConfigPackageSigningKeyRing | null,
): ConfigPackageSignatureVerification {
  if (signature === null) return { state: 'unsigned', keyId: null };
  if (ring === null) return { state: 'no_key', keyId: signatureKeyId };
  if (signatureKeyId !== null) {
    const key = ring.find(signatureKeyId);
    if (key === undefined) return { state: 'unknown_key', keyId: signatureKeyId };
    return {
      state: verifyConfigPackageSignature(checksum, signature, key.secret),
      keyId: signatureKeyId,
    };
  }
  for (const key of ring.keys) {
    if (verifyConfigPackageSignature(checksum, signature, key.secret) === 'valid') {
      return { state: 'valid', keyId: key.keyId };
    }
  }
  return { state: 'invalid', keyId: null };
}

/** True when this build can read the declared format. */
export function isSupportedConfigPackageFormatVersion(value: number): boolean {
  return configPackageSupportedFormatVersions.includes(value);
}
