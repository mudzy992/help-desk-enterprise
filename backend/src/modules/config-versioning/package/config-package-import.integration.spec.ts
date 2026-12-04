import { randomUUID } from 'node:crypto';
import { PrismaPg } from '@prisma/adapter-pg';
import { PrismaClient } from '../../../generated/prisma/client';
import type { PrismaService } from '../../../common/prisma/prisma.service';
import type { SettingsService } from '../../settings/settings.service';
import type { SettingsRegistry } from '../../settings/settings.types';
import { ConfigPackageService } from './config-package.service';
import { computeConfigPackageChecksum, signConfigPackageChecksum } from './config-package-integrity';
import { parseConfigPackage } from './parse-config-package';
import type { ConfigPackageHeader, PortableConfig } from './config-package.types';

/*
  W3.65 (`BA-config-versioning-13`) against a real PostgreSQL.

  The unit specs prove the verdict and the order of the writes. Only the database can
  prove what the finding was about: the same package cannot produce a second version —
  not sequentially, not concurrently — and the number it would have taken is not burned
  when the claim loses the race. The audit entry must carry the package identity the
  ledger is keyed by.
*/
const url = process.env.PRIVACY_IT_DATABASE_URL;
const describeIfDatabase = url ? describe : describe.skip;
const stamp = `${Date.now()}-${process.pid}`;
const key = 'k'.repeat(40);

const content = {
  scopes: [],
  settings: {},
  routing: { rules: [] },
  sla: { calendars: [], profiles: [], rules: [], escalations: [], priorityMatrix: [] },
  catalog: { services: [] },
  forms: { versions: [] },
  templates: null,
} as unknown as PortableConfig;

function buildPackage(packageId: string): unknown {
  const header: ConfigPackageHeader = {
    format: 'helpdesk-config-package',
    formatVersion: 2,
    appVersion: '1.0.0',
    sourceEnvironment: 'staging',
    sourceVersion: 4,
    exportedAt: new Date().toISOString(),
    includesEnvironmentBound: false,
    packageId,
    signatureKeyId: 'primary',
  };
  const checksum = computeConfigPackageChecksum(header, content);
  return { ...header, content, checksum, signature: signConfigPackageChecksum(checksum, key) };
}

describe('config package import ledger fixture (W3.65)', () => {
  // The integration run happens on CI; this proves the *fixture* is a package the
  // parser accepts, so a future edit to it cannot fail as "invalid package" on a
  // database we cannot reach from here.
  it('builds a package the parser accepts', () => {
    expect(parseConfigPackage(buildPackage(randomUUID())).formatVersion).toBe(2);
  });
});

describeIfDatabase('config package import ledger (W3.65)', () => {
  jest.setTimeout(120_000);
  let prisma: PrismaClient;
  let service: ConfigPackageService;
  const createdVersions: string[] = [];
  const createdPackages: string[] = [];
  const savedEnvironment = process.env;

  beforeAll(() => {
    prisma = new PrismaClient({ adapter: new PrismaPg({ connectionString: url! }) });
    process.env = {
      ...savedEnvironment,
      CONFIG_PACKAGE_SIGNING_KEYS: `primary:${key}`,
      CONFIG_PACKAGE_SIGNING_ACTIVE_KEY_ID: 'primary',
    };
    delete process.env.CONFIG_PACKAGE_SIGNING_KEY;
    const settingsService = {
      getPublicSettings: async () => ({}),
      getPrivateSettings: async () => ({}),
    };
    const registry = { getDefinition: () => undefined } as unknown as SettingsRegistry;
    service = new ConfigPackageService(
      prisma as unknown as PrismaService,
      { findById: async () => null } as never,
      settingsService as unknown as SettingsService,
      registry,
      { load: async () => ({ enabled: true, scopes: ['settings', 'routing'] }) } as never,
      { assertConfirmed: async () => 'totp' } as never,
    );
  });

  afterAll(async () => {
    process.env = savedEnvironment;
    if (createdPackages.length > 0) {
      await prisma.configPackageImport.deleteMany({ where: { id: { in: createdPackages } } });
    }
    if (createdVersions.length > 0) {
      await prisma.auditLog.deleteMany({
        where: { entityType: 'config_version', entityId: { in: createdVersions } },
      });
      await prisma.configVersion.deleteMany({ where: { id: { in: createdVersions } } });
    }
    await prisma.$disconnect();
  });

  it('records the package once and refuses the same file afterwards', async () => {
    const packageId = randomUUID();
    createdPackages.push(packageId);
    const pkg = buildPackage(packageId);

    const first = await service.importPackage(
      pkg,
      { mappings: {}, applyEnvironmentBound: false, confirmUnsigned: false, releaseNotes: `W3.65 ${stamp}` },
      null,
      {},
    );
    createdVersions.push(first.id);

    const ledger = await prisma.configPackageImport.findUniqueOrThrow({ where: { id: packageId } });
    expect(ledger.configVersionId).toBe(first.id);
    expect(ledger.signature).toBe('valid');
    expect(ledger.signatureKeyId).toBe('primary');

    const audit = await prisma.auditLog.findFirst({
      where: { entityType: 'config_version', entityId: first.id, action: 'config_version.import' },
    });
    expect(audit?.metadata).toMatchObject({ packageId, signature: 'valid', signatureKeyId: 'primary' });

    const preview = await service.previewImport(pkg, {
      mappings: {},
      applyEnvironmentBound: false,
      confirmUnsigned: false,
    });
    expect(preview.canImport).toBe(false);
    expect(preview.blockers).toEqual(['replayed']);
    expect(preview.replay).toMatchObject({ alreadyImported: true });

    await expect(
      service.importPackage(
        pkg,
        { mappings: {}, applyEnvironmentBound: false, confirmUnsigned: false, releaseNotes: undefined },
        null,
        {},
      ),
    ).rejects.toMatchObject({ code: 'CONFIG_PACKAGE_REPLAYED' });
  });

  it('lets exactly one of two concurrent imports of the same package through', async () => {
    const packageId = randomUUID();
    createdPackages.push(packageId);
    const pkg = buildPackage(packageId);
    const options = {
      mappings: {},
      applyEnvironmentBound: false,
      confirmUnsigned: false,
      releaseNotes: `W3.65 race ${stamp}`,
    };

    const results = await Promise.allSettled([
      service.importPackage(pkg, options, null, {}),
      service.importPackage(pkg, options, null, {}),
    ]);
    const fulfilled = results.filter((result) => result.status === 'fulfilled');
    const rejected = results.filter(
      (result): result is PromiseRejectedResult => result.status === 'rejected',
    );
    expect(fulfilled).toHaveLength(1);
    expect(rejected).toHaveLength(1);
    expect((rejected[0]!.reason as { code?: string }).code).toBe('CONFIG_PACKAGE_REPLAYED');

    const fulfilledValue = (fulfilled[0] as PromiseFulfilledResult<{ id: string }>).value;
    createdVersions.push(fulfilledValue.id);
    // Exactly one draft exists for that identity.
    const versions = await prisma.configPackageImport.findMany({ where: { id: packageId } });
    expect(versions).toHaveLength(1);
    expect(versions[0]!.configVersionId).toBe(fulfilledValue.id);
  });

  it('leaves no version behind when the ledger claims the package first', async () => {
    const existing = randomUUID();
    createdPackages.push(existing);
    const pkg = buildPackage(existing);
    // Pre-claim the identity, as a concurrent import would.
    await prisma.configPackageImport.create({
      data: {
        id: existing,
        checksum: computeConfigPackageChecksum(
          { ...(pkg as ConfigPackageHeader), formatVersion: 2, packageId: existing },
          content,
        ),
        sourceVersion: 4,
        signature: 'valid',
        signatureKeyId: 'primary',
      },
    });

    const before = await prisma.configVersion.count();
    await expect(
      service.importPackage(
        pkg,
        { mappings: {}, applyEnvironmentBound: false, confirmUnsigned: false, releaseNotes: undefined },
        null,
        {},
      ),
    ).rejects.toMatchObject({ code: 'CONFIG_PACKAGE_REPLAYED' });
    expect(await prisma.configVersion.count()).toBe(before);
  });
});
