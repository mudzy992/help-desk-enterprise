import {
  assertCliManifestDigest,
  canonicalizeCliManifest,
  computeCliManifestDigest,
} from './cli-manifest-digest';

describe('CLI manifest digest (W1.17)', () => {
  it('canonicalizes object keys by code unit and preserves array order', () => {
    const left = { z: 1, nested: { beta: true, alpha: 'ok' }, values: [3, 2, 1] };
    const right = { values: [3, 2, 1], nested: { alpha: 'ok', beta: true }, z: 1 };
    expect(canonicalizeCliManifest(left)).toBe(canonicalizeCliManifest(right));
    expect(computeCliManifestDigest(left)).toBe(computeCliManifestDigest(right));
    expect(computeCliManifestDigest(left)).toMatch(/^[a-f0-9]{64}$/u);
    expect(computeCliManifestDigest(left)).not.toBe(computeCliManifestDigest({ ...right, values: [1, 2, 3] }));
  });

  it.each([
    ['undefined', { value: undefined }],
    ['non-finite number', { value: Number.NaN }],
    ['date object', { value: new Date('2026-10-29T00:00:00.000Z') }],
  ])('refuses %s instead of creating an ambiguous digest', (_name, value) => {
    expect(() => computeCliManifestDigest(value)).toThrow();
  });

  it('rejects circular and oversized manifests', () => {
    const circular: Record<string, unknown> = {};
    circular.self = circular;
    expect(() => computeCliManifestDigest(circular)).toThrow('CLI_MANIFEST_CYCLE');
    expect(() => computeCliManifestDigest({ value: 'x'.repeat(4 * 1024 * 1024) })).toThrow('CLI_MANIFEST_TOO_LARGE');
  });

  it('accepts only a lowercase SHA-256 hex digest', () => {
    expect(() => assertCliManifestDigest('a'.repeat(64))).not.toThrow();
    expect(() => assertCliManifestDigest('A'.repeat(64))).toThrow('CLI_MANIFEST_DIGEST_INVALID');
    expect(() => assertCliManifestDigest('b'.repeat(63))).toThrow('CLI_MANIFEST_DIGEST_INVALID');
  });
});
