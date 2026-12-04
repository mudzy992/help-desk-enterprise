import { assertConfigPackageStructure, ConfigPackageStructureError } from './assert-package-structure';
import { configPackageMaxBytes, configPackageStructureLimits } from './config-package.constants';
import { computeConfigPackageChecksum, signConfigPackageChecksum } from './config-package-integrity';
import type { ConfigPackageHeader, PortableConfig } from './config-package.types';
import { ConfigPackageFormatError, parseConfigPackage } from './parse-config-package';

/*
 * W3.65 (`BA-config-versioning-13`): the parser bounded bytes, never work.
 *
 * A 5 MB upload is still 5 MB of `JSON.parse` output, and everything after it — the
 * validation list, the resolution plan, the audit row — was proportional to whatever the
 * file contained. `exportedAt` was any non-empty string ("yesterday" was a date) and
 * `sourceVersion` was any integer, including 0 and -4.
 *
 * These tests pin the ceilings and the header sanity checks.
 */
const content = {
  scopes: [],
  settings: {},
  routing: { rules: [] },
  sla: { calendars: [], profiles: [], rules: [], escalations: [], priorityMatrix: [] },
  catalog: { services: [] },
  forms: { versions: [] },
  templates: null,
} as unknown as PortableConfig;

const header: ConfigPackageHeader = {
  format: 'helpdesk-config-package',
  formatVersion: 2,
  appVersion: '1.0.0',
  sourceEnvironment: 'staging',
  sourceVersion: 4,
  exportedAt: '2026-10-20T09:00:00.000Z',
  includesEnvironmentBound: false,
  packageId: '3f2b8c1e-9a4d-4c77-8f10-2b6d5e7a9c01',
  signatureKeyId: 'primary',
};

function packageOf(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  const merged = { ...header, ...overrides } as ConfigPackageHeader;
  const checksum = computeConfigPackageChecksum(merged, content);
  return {
    ...merged,
    content,
    checksum,
    signature: signConfigPackageChecksum(checksum, 'k'.repeat(40)),
  };
}

function deepObject(depth: number): unknown {
  let node: unknown = 'leaf';
  for (let index = 0; index < depth; index += 1) node = { nested: node };
  return node;
}

describe('upload ceilings (W3.65)', () => {
  it('accepts a document within every limit', () => {
    expect(() => assertConfigPackageStructure({ a: [1, 2, { b: 'c' }] })).not.toThrow();
    // The exporter's own worst case still fits.
    expect(configPackageStructureLimits.maxStringLength).toBeGreaterThan(5_000);
    expect(configPackageStructureLimits.maxNodes * 8).toBeGreaterThan(configPackageMaxBytes / 4);
  });

  it('refuses a document nested deeper than the limit, with the path that broke it', () => {
    expect(() => assertConfigPackageStructure(deepObject(configPackageStructureLimits.maxDepth))).not.toThrow();
    expect(() =>
      assertConfigPackageStructure(deepObject(configPackageStructureLimits.maxDepth + 2)),
    ).toThrow(ConfigPackageStructureError);
  });

  it('refuses a single array longer than the limit', () => {
    const long = new Array(configPackageStructureLimits.maxArrayLength + 1).fill(0);
    try {
      assertConfigPackageStructure({ content: { routing: { rules: long } } });
      throw new Error('expected a refusal');
    } catch (error) {
      expect(error).toBeInstanceOf(ConfigPackageStructureError);
      expect((error as ConfigPackageStructureError).limit).toBe('maxArrayLength');
      expect((error as ConfigPackageStructureError).path).toContain('$.content.routing.rules');
    }
  });

  it('refuses a string longer than the limit', () => {
    expect(() =>
      assertConfigPackageStructure({ body: 'x'.repeat(configPackageStructureLimits.maxStringLength + 1) }),
    ).toThrow(ConfigPackageStructureError);
  });

  it('refuses a document with too many nodes in total', () => {
    // 70 000 rows × 3 nodes is seven times any real package and still well under 5 MB.
    const rows = Array.from({ length: 70_000 }, (_, index) => ({ index, name: `row-${index}` }));
    expect(() => assertConfigPackageStructure({ rows })).toThrow(ConfigPackageStructureError);
  });

  it('surfaces as a package format error, so the API answers CONFIG_PACKAGE_INVALID', () => {
    const hostile = {
      ...packageOf(),
      content: { ...content, routing: { rules: new Array(30_000).fill({}) } },
    };
    expect(() => parseConfigPackage(hostile)).toThrow(ConfigPackageFormatError);
  });
});

describe('package header sanity (W3.65)', () => {
  it('accepts a well-formed format-2 package', () => {
    const parsed = parseConfigPackage(packageOf());
    expect(parsed.formatVersion).toBe(2);
    expect(parsed.packageId).toBe(header.packageId);
    expect(parsed.signatureKeyId).toBe('primary');
  });

  it('refuses an exportedAt that is not the exporter format', () => {
    for (const exportedAt of ['yesterday', '2026-10-20', '2026-02-30T00:00:00.000Z', '2026-10-20T09:00:00Z']) {
      expect(() => parseConfigPackage(packageOf({ exportedAt }))).toThrow(ConfigPackageFormatError);
    }
  });

  it('refuses a sourceVersion that is not a positive version number', () => {
    for (const sourceVersion of [0, -4, 1.5]) {
      expect(() => parseConfigPackage(packageOf({ sourceVersion }))).toThrow(ConfigPackageFormatError);
    }
  });

  it('requires the identity fields on a format-2 package and forbids them on a format-1 one', () => {
    expect(() => parseConfigPackage(packageOf({ packageId: undefined }))).toThrow(ConfigPackageFormatError);
    expect(() => parseConfigPackage(packageOf({ packageId: 'not-a-uuid' }))).toThrow(ConfigPackageFormatError);
    expect(() => parseConfigPackage(packageOf({ signatureKeyId: 'UPPER CASE' }))).toThrow(
      ConfigPackageFormatError,
    );

    // A v1 header with a packageId would let an unnamed package claim an identity it
    // never had - and the field is outside the v1 checksum, so it could be edited freely.
    const legacy = { ...packageOf(), formatVersion: 1, packageId: undefined, signatureKeyId: undefined };
    expect(() => parseConfigPackage(legacy)).not.toThrow();
    expect(() => parseConfigPackage({ ...legacy, packageId: header.packageId })).toThrow(
      ConfigPackageFormatError,
    );
  });

  it('refuses a format version this build does not read', () => {
    expect(() => parseConfigPackage(packageOf({ formatVersion: 3 }))).toThrow(ConfigPackageFormatError);
    expect(() => parseConfigPackage(packageOf({ formatVersion: 0 }))).toThrow(ConfigPackageFormatError);
  });
});
