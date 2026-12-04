import {
  computeConfigPackageChecksum,
  configPackageChecksumHeader,
  readConfigPackageSigningKeyRing,
  signConfigPackageChecksum,
  verifyConfigPackageSignature,
  verifyConfigPackageSignatureWithRing,
} from './config-package-integrity';
import type { ConfigPackageHeader, PortableConfig } from './config-package.types';

/*
 * W3.65 (`BA-config-versioning-13`): one shared HMAC key proved only that a file was
 * built by *someone* holding the secret.
 *
 * These tests pin the three properties the ring has to have for that to change:
 * a package names the key that signed it, an unnamed (v1) package still verifies, and
 * a key the operator retired keeps verifying its own packages until it is removed.
 */
const keyA = 'a'.repeat(48);
const keyB = 'b'.repeat(48);

const v1Header: ConfigPackageHeader = {
  format: 'helpdesk-config-package',
  formatVersion: 1,
  appVersion: '1.0.0',
  sourceEnvironment: 'staging',
  sourceVersion: 4,
  exportedAt: '2026-10-01T00:00:00.000Z',
  includesEnvironmentBound: false,
};

const v2Header: ConfigPackageHeader = {
  ...v1Header,
  formatVersion: 2,
  packageId: '3f2b8c1e-9a4d-4c77-8f10-2b6d5e7a9c01',
  signatureKeyId: 'primary',
};

const content = {
  scopes: [],
  settings: {},
  routing: { rules: [] },
  sla: { calendars: [], profiles: [], rules: [], escalations: [], priorityMatrix: [] },
  catalog: { services: [] },
  forms: { versions: [] },
  templates: null,
} as unknown as PortableConfig;

function env(values: Record<string, string>): NodeJS.ProcessEnv {
  return values as NodeJS.ProcessEnv;
}

describe('config package key ring (W3.65)', () => {
  it('parses a ring from CONFIG_PACKAGE_SIGNING_KEYS and honours the active key', () => {
    const ring = readConfigPackageSigningKeyRing(
      env({
        CONFIG_PACKAGE_SIGNING_KEYS: `primary:${keyA}, previous:${keyB}`,
        CONFIG_PACKAGE_SIGNING_ACTIVE_KEY_ID: 'primary',
      }),
    );
    expect(ring).not.toBeNull();
    expect(ring!.activeKeyId).toBe('primary');
    expect(ring!.keys.map((key) => key.keyId)).toEqual(['primary', 'previous']);
    expect(ring!.find('previous')?.secret).toBe(keyB);
    expect(ring!.find('nope')).toBeUndefined();
  });

  it('falls back to the legacy single key so existing packages keep verifying', () => {
    const ring = readConfigPackageSigningKeyRing(env({ CONFIG_PACKAGE_SIGNING_KEY: keyA }));
    expect(ring?.activeKeyId).toBe('legacy');
    expect(ring?.keys).toHaveLength(1);
  });

  it('keeps the legacy key in the ring during a rotation', () => {
    const ring = readConfigPackageSigningKeyRing(
      env({
        CONFIG_PACKAGE_SIGNING_KEY: keyA,
        CONFIG_PACKAGE_SIGNING_KEYS: `2026-10:${keyB}`,
        CONFIG_PACKAGE_SIGNING_ACTIVE_KEY_ID: '2026-10',
      }),
    );
    expect(ring?.activeKeyId).toBe('2026-10');
    expect(ring?.find('legacy')?.secret).toBe(keyA);
  });

  it('returns null when nothing usable is configured', () => {
    expect(readConfigPackageSigningKeyRing(env({}))).toBeNull();
    // Too short to be a secret, and a key id that would break the header grammar.
    expect(
      readConfigPackageSigningKeyRing(env({ CONFIG_PACKAGE_SIGNING_KEYS: `UPPER:${keyA}` })),
    ).toBeNull();
    expect(readConfigPackageSigningKeyRing(env({ CONFIG_PACKAGE_SIGNING_KEY: 'short' }))).toBeNull();
  });

  it('refuses to guess an active key when the named one is not trusted', () => {
    const ring = readConfigPackageSigningKeyRing(
      env({
        CONFIG_PACKAGE_SIGNING_KEYS: `primary:${keyA},secondary:${keyB}`,
        CONFIG_PACKAGE_SIGNING_ACTIVE_KEY_ID: 'retired',
      }),
    );
    // Two keys and no resolvable active one: signing refuses instead of picking.
    expect(ring?.activeKeyId).toBeNull();
  });

  it('drops malformed entries without dropping the whole ring', () => {
    const ring = readConfigPackageSigningKeyRing(
      env({ CONFIG_PACKAGE_SIGNING_KEYS: `primary:${keyA},broken,short:abc` }),
    );
    expect(ring?.keys.map((key) => key.keyId)).toEqual(['primary']);
  });
});

describe('config package signature verification (W3.65)', () => {
  const ring = readConfigPackageSigningKeyRing(
    env({
      CONFIG_PACKAGE_SIGNING_KEYS: `primary:${keyA},previous:${keyB}`,
      CONFIG_PACKAGE_SIGNING_ACTIVE_KEY_ID: 'primary',
    }),
  )!;

  it('names the key that verified a format-2 package', () => {
    const checksum = computeConfigPackageChecksum(v2Header, content);
    const signature = signConfigPackageChecksum(checksum, keyA);
    expect(verifyConfigPackageSignatureWithRing(checksum, signature, 'primary', ring)).toEqual({
      state: 'valid',
      keyId: 'primary',
    });
    expect(verifyConfigPackageSignatureWithRing(checksum, signature, 'previous', ring).state).toBe(
      'invalid',
    );
  });

  it('reports an unknown key as unknown, not as tampering', () => {
    const checksum = computeConfigPackageChecksum(v2Header, content);
    const signature = signConfigPackageChecksum(checksum, keyB);
    expect(
      verifyConfigPackageSignatureWithRing(checksum, signature, 'somebody-else', ring),
    ).toEqual({ state: 'unknown_key', keyId: 'somebody-else' });
  });

  it('still verifies a format-1 package against any trusted key', () => {
    const checksum = computeConfigPackageChecksum(v1Header, content);
    // Signed with the key that has since been demoted to "previous".
    const signature = signConfigPackageChecksum(checksum, keyB);
    expect(verifyConfigPackageSignatureWithRing(checksum, signature, null, ring)).toEqual({
      state: 'valid',
      keyId: 'previous',
    });
    expect(
      verifyConfigPackageSignatureWithRing(checksum, signConfigPackageChecksum(checksum, 'c'.repeat(48)), null, ring)
        .state,
    ).toBe('invalid');
  });

  it('distinguishes unsigned from "this installation has no key"', () => {
    const checksum = computeConfigPackageChecksum(v1Header, content);
    expect(verifyConfigPackageSignatureWithRing(checksum, null, null, ring).state).toBe('unsigned');
    expect(
      verifyConfigPackageSignatureWithRing(checksum, signConfigPackageChecksum(checksum, keyA), null, null).state,
    ).toBe('no_key');
  });

  it('keeps the single-key helper behaviour stable for existing callers', () => {
    const checksum = computeConfigPackageChecksum(v1Header, content);
    const signature = signConfigPackageChecksum(checksum, keyA);
    expect(verifyConfigPackageSignature(checksum, signature, keyA)).toBe('valid');
    expect(verifyConfigPackageSignature(checksum, signature, keyB)).toBe('invalid');
    expect(verifyConfigPackageSignature(checksum, null, keyA)).toBe('unsigned');
    expect(verifyConfigPackageSignature(checksum, signature, null)).toBe('no_key');
  });
});

describe('checksum header (W3.65)', () => {
  it('covers the identity fields of a format-2 package', () => {
    const base = computeConfigPackageChecksum(v2Header, content);
    expect(computeConfigPackageChecksum({ ...v2Header, packageId: undefined }, content)).not.toBe(base);
    expect(computeConfigPackageChecksum({ ...v2Header, signatureKeyId: 'other' }, content)).not.toBe(base);
  });

  it('does not let a format-2 package masquerade as format 1', () => {
    // Downgrading the header drops packageId/signatureKeyId from the checksum input, so
    // the stored checksum no longer matches. That is the point: v1 has no identity to
    // strip and v2 cannot be edited back into it.
    const v2Checksum = computeConfigPackageChecksum(v2Header, content);
    expect(computeConfigPackageChecksum({ ...v2Header, formatVersion: 1 }, content)).not.toBe(v2Checksum);
    expect(Object.keys(configPackageChecksumHeader(v1Header))).not.toContain('packageId');
    expect(Object.keys(configPackageChecksumHeader(v2Header))).toContain('packageId');
  });
});
