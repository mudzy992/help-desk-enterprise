import { UnauthorizedException } from '@nestjs/common';
import { ConfigPackageService } from './config-package.service';
import { computeConfigPackageChecksum, signConfigPackageChecksum } from './config-package-integrity';
import type { ConfigPackageHeader, PortableConfig } from './config-package.types';
import { stepUpPurposes } from '../../security/step-up-purposes';

/*
 * W3.65 (`BA-config-versioning-13`): the import path, at the service boundary.
 *
 * The policy spec proves the verdict arithmetic; this one proves the service obeys it —
 * that the refusal reaches the caller as the documented code with its context, that the
 * anti-replay claim is written **before** a version number is allocated, and that
 * accepting an unverifiable package costs a fresh identity proof which lands in the
 * audit entry.
 */
jest.mock('../collect-config-snapshot', () => ({
  collectConfigSnapshot: jest.fn(async () => ({ scopes: [], settings: {} })),
}));
jest.mock('./load-config-reference-index', () => ({
  loadConfigReferenceIndex: jest.fn(async () => ({})),
}));
jest.mock('./resolve-portable-config', () => ({
  resolvePortableConfig: jest.fn(() => ({
    snapshot: { scopes: [], settings: {} },
    items: [],
    settings: { applied: [], skippedEnvironmentBound: [], skippedUnknown: [] },
    created: { calendars: [], slaProfiles: [] },
    skipped: { services: [], formVersions: [], responseTemplates: [], playbooks: [] },
    blockingCount: 0,
  })),
}));
jest.mock('../create-config-version-row', () => ({
  createConfigVersionRow: jest.fn(async () => ({ id: 'created-version', version: 8 })),
}));
jest.mock('../record-config-version-audit', () => ({
  recordConfigVersionAudit: jest.fn(async () => undefined),
}));

import { createConfigVersionRow } from '../create-config-version-row';
import { recordConfigVersionAudit } from '../record-config-version-audit';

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

function packageOf(options: { signed?: boolean; overrides?: Partial<ConfigPackageHeader> } = {}): unknown {
  const merged = { ...header, ...options.overrides } as ConfigPackageHeader;
  const checksum = computeConfigPackageChecksum(merged, content);
  return {
    ...merged,
    content,
    checksum,
    signature: options.signed === false ? null : signConfigPackageChecksum(checksum, key),
  };
}

type Harness = {
  service: ConfigPackageService;
  prisma: {
    configPackageImport: { findUnique: jest.Mock; create: jest.Mock; update: jest.Mock };
    configVersion: { findUniqueOrThrow: jest.Mock };
    $transaction: jest.Mock;
  };
  assertConfirmed: jest.Mock;
};

function buildHarness(
  options: {
    settings?: Record<string, unknown>;
    previousImport?: { importedAt: Date; importedByUserId: string | null } | null;
    createError?: unknown;
  } = {},
): Harness {
  const prisma: {
    configPackageImport: { findUnique: jest.Mock; create: jest.Mock; update: jest.Mock };
    configVersion: { findUniqueOrThrow: jest.Mock };
    $transaction: jest.Mock;
  } = {
    configPackageImport: {
      findUnique: jest.fn(async () => options.previousImport ?? null),
      create: jest.fn(async () => {
        if (options.createError !== undefined) throw options.createError;
        return {};
      }),
      update: jest.fn(async () => ({})),
    },
    configVersion: {
      findUniqueOrThrow: jest.fn(async () => ({
        id: 'created-version',
        version: 8,
        status: 'DRAFT',
        snapshot: { scopes: [], settings: {} },
        releaseNotes: 'import',
        createdByUserId: 'user-1',
        activatedAt: null,
        createdAt: new Date('2026-10-29T10:00:00.000Z'),
        updatedAt: new Date('2026-10-29T10:00:00.000Z'),
        importMeta: {},
      })),
    },
    $transaction: jest.fn(async (callback: (client: unknown) => unknown) => callback(prisma)),
  };
  const repository = { findById: jest.fn() };
  const settingsService = {
    getSetting: jest.fn(async () => ''),
    getPrivateSettings: jest.fn(async () => options.settings ?? {}),
  };
  const configurationLoader = { load: jest.fn(async () => ({ enabled: true, scopes: [] })) };
  const registry = { getDefinition: jest.fn(() => undefined) };
  const assertConfirmed = jest.fn(async () => 'totp');
  const service = new ConfigPackageService(
    prisma as never,
    repository as never,
    settingsService as never,
    registry as never,
    configurationLoader as never,
    { assertConfirmed } as never,
  );
  return { service, prisma, assertConfirmed };
}

const options = { mappings: {}, applyEnvironmentBound: false, confirmUnsigned: false, releaseNotes: undefined };

describe('config package import guard (W3.65)', () => {
  const savedEnvironment = process.env;
  beforeEach(() => {
    jest.clearAllMocks();
    process.env = { ...savedEnvironment };
    delete process.env.CONFIG_PACKAGE_SIGNING_KEY;
    delete process.env.CONFIG_PACKAGE_SIGNING_KEYS;
    delete process.env.CONFIG_PACKAGE_SIGNING_ACTIVE_KEY_ID;
  });
  afterAll(() => {
    process.env = savedEnvironment;
  });

  it('refuses an unsigned package when a key ring is configured, before writing anything', async () => {
    process.env.CONFIG_PACKAGE_SIGNING_KEYS = `primary:${key}`;
    process.env.CONFIG_PACKAGE_SIGNING_ACTIVE_KEY_ID = 'primary';
    const { service, prisma, assertConfirmed } = buildHarness();

    await expect(service.importPackage(packageOf({ signed: false }), options, 'user-1', {})).rejects.toMatchObject({
      code: 'CONFIG_PACKAGE_SIGNATURE_REQUIRED',
    });
    expect(prisma.$transaction).not.toHaveBeenCalled();
    // Ticking the box is not an answer when the installation requires signatures.
    expect(assertConfirmed).not.toHaveBeenCalled();
  });

  it('refuses a package signed by a key this installation does not trust, naming the key', async () => {
    process.env.CONFIG_PACKAGE_SIGNING_KEYS = `primary:${key}`;
    process.env.CONFIG_PACKAGE_SIGNING_ACTIVE_KEY_ID = 'primary';
    const { service } = buildHarness();

    await expect(
      service.importPackage(packageOf({ overrides: { signatureKeyId: 'someone-else' } }), options, 'user-1', {}),
    ).rejects.toMatchObject({
      code: 'CONFIG_PACKAGE_SIGNATURE_KEY_UNKNOWN',
      context: { signatureKeyId: 'someone-else' },
    });
  });

  it('refuses a bit-flipped package as tampering, not as an unknown signer', async () => {
    process.env.CONFIG_PACKAGE_SIGNING_KEYS = `primary:${key}`;
    process.env.CONFIG_PACKAGE_SIGNING_ACTIVE_KEY_ID = 'primary';
    const { service } = buildHarness();
    const tampered = packageOf() as Record<string, unknown>;
    tampered.sourceVersion = 5;

    await expect(service.importPackage(tampered, options, 'user-1', {})).rejects.toMatchObject({
      code: 'CONFIG_PACKAGE_CHECKSUM_MISMATCH',
    });
  });

  it('refuses a package that was already imported, with the ledger row as context', async () => {
    process.env.CONFIG_PACKAGE_SIGNING_KEYS = `primary:${key}`;
    process.env.CONFIG_PACKAGE_SIGNING_ACTIVE_KEY_ID = 'primary';
    const { service, prisma } = buildHarness({
      previousImport: { importedAt: new Date('2026-10-21T08:00:00.000Z'), importedByUserId: 'user-9' },
    });

    await expect(service.importPackage(packageOf(), options, 'user-1', {})).rejects.toMatchObject({
      code: 'CONFIG_PACKAGE_REPLAYED',
      context: { importedAt: '2026-10-21T08:00:00.000Z', importedByUserId: 'user-9' },
    });
    expect(prisma.configPackageImport.create).not.toHaveBeenCalled();
  });

  it('refuses a source that the policy does not accept, naming the allowed set', async () => {
    process.env.CONFIG_PACKAGE_SIGNING_KEYS = `primary:${key}`;
    process.env.CONFIG_PACKAGE_SIGNING_ACTIVE_KEY_ID = 'primary';
    const { service } = buildHarness({
      settings: { 'private.configVersioning.packageImport.allowedSourceEnvironments': 'production' },
    });

    await expect(service.importPackage(packageOf(), options, 'user-1', {})).rejects.toMatchObject({
      code: 'CONFIG_PACKAGE_SOURCE_NOT_ALLOWED',
      context: { sourceEnvironment: 'staging', allowedSourceEnvironments: ['production'] },
    });
  });

  it('refuses a package older than the configured window', async () => {
    process.env.CONFIG_PACKAGE_SIGNING_KEYS = `primary:${key}`;
    process.env.CONFIG_PACKAGE_SIGNING_ACTIVE_KEY_ID = 'primary';
    const { service } = buildHarness({
      settings: { 'private.configVersioning.packageImport.maxAgeDays': 7 },
    });

    await expect(
      service.importPackage(packageOf({ overrides: { exportedAt: '2026-01-05T00:00:00.000Z' } }), options, 'user-1', {}),
    ).rejects.toMatchObject({
      code: 'CONFIG_PACKAGE_EXPIRED',
      context: { exportedAt: '2026-01-05T00:00:00.000Z', expiresAt: '2026-01-12T00:00:00.000Z' },
    });
  });

  it('imports an unsigned package on an installation without keys only with the box ticked', async () => {
    const { service } = buildHarness();

    await expect(service.importPackage(packageOf({ signed: false }), options, 'user-1', {})).rejects.toMatchObject({
      code: 'CONFIG_PACKAGE_UNSIGNED_NOT_CONFIRMED',
    });
  });

  it('asks for an identity proof once the operator accepts an unverifiable package, and records it', async () => {
    const { service, prisma, assertConfirmed } = buildHarness();
    assertConfirmed.mockResolvedValue('passkey');

    const result = await service.importPackage(
      packageOf({ signed: false }),
      { ...options, confirmUnsigned: true },
      'user-1',
      { code: '123456', sessionId: 'session-1' },
    );

    expect(assertConfirmed).toHaveBeenCalledWith({
      caller: { subjectId: 'user-1', sessionId: 'session-1' },
      purpose: stepUpPurposes.configImport,
      code: '123456',
      requireLocalSuperAdmin: false,
    });
    // The claim is written before the number is allocated, so a replay cannot burn one.
    const claimOrder = prisma.configPackageImport.create.mock.invocationCallOrder[0];
    const allocateOrder = (createConfigVersionRow as unknown as jest.Mock).mock.invocationCallOrder[0];
    expect(claimOrder).toBeLessThan(allocateOrder);
    expect(prisma.configPackageImport.update).toHaveBeenCalledWith({
      where: { id: header.packageId },
      data: { configVersionId: 'created-version' },
    });
    expect(recordConfigVersionAudit).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({
        action: 'config_version.import',
        metadata: expect.objectContaining({
          signature: 'unsigned',
          stepUp: 'passkey',
          packageId: header.packageId,
        }),
      }),
    );
    expect(result.report.signature).toBe('unsigned');
  });

  it('writes nothing when the identity proof fails', async () => {
    const { service, prisma } = buildHarness();
    const denial = new UnauthorizedException({ code: 'IDENTITY_CONFIRMATION_FAILED' });
    (service as unknown as { stepUpPolicy: { assertConfirmed: jest.Mock } }).stepUpPolicy.assertConfirmed =
      jest.fn(async () => {
        throw denial;
      });

    await expect(
      service.importPackage(packageOf({ signed: false }), { ...options, confirmUnsigned: true }, 'user-1', {}),
    ).rejects.toBe(denial);
    expect(prisma.$transaction).not.toHaveBeenCalled();
    expect(recordConfigVersionAudit).not.toHaveBeenCalled();
  });

  it('answers a caller with no subject with the identity-confirmation contract', async () => {
    const { service } = buildHarness();

    await expect(
      service.importPackage(packageOf({ signed: false }), { ...options, confirmUnsigned: true }, null, {}),
    ).rejects.toMatchObject({ response: { code: 'IDENTITY_CONFIRMATION_REQUIRED' } });
  });

  it('turns a lost race on the ledger into a replay refusal instead of a second version', async () => {
    process.env.CONFIG_PACKAGE_SIGNING_KEYS = `primary:${key}`;
    process.env.CONFIG_PACKAGE_SIGNING_ACTIVE_KEY_ID = 'primary';
    const { service, prisma } = buildHarness({ createError: Object.assign(new Error('duplicate'), { code: 'P2002' }) });

    await expect(service.importPackage(packageOf(), options, 'user-1', {})).rejects.toMatchObject({
      code: 'CONFIG_PACKAGE_REPLAYED',
    });
    // The version row is written inside the same transaction, so it is rolled back.
    expect(prisma.configPackageImport.update).not.toHaveBeenCalled();
  });

  it('reports the same verdict on the preview that the import enforces', async () => {
    const { service } = buildHarness({
      previousImport: { importedAt: new Date('2026-10-21T08:00:00.000Z'), importedByUserId: 'user-9' },
    });

    const report = await service.previewImport(packageOf({ signed: false }), options);
    expect(report.canImport).toBe(false);
    expect(report.blockers).toEqual(['replayed', 'unsigned_not_confirmed']);
    expect(report.replay).toMatchObject({ alreadyImported: true, importedByUserId: 'user-9' });
    expect(report.policy).toMatchObject({ signingKeysConfigured: false, signedPackageRequired: false });
  });
});
