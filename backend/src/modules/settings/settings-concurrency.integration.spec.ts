import { PrismaPg } from '@prisma/adapter-pg';
import { PrismaClient } from '../../generated/prisma/client';
import type { PrismaService } from '../../common/prisma/prisma.service';
import { changeLogEntityTypes } from '../change-log/change-log.constants';
import { applicationSettings } from './definitions/application-settings';
import { createSettingsRegistry } from './registry/create-settings-registry';
import { settingKeys } from './setting-keys';
import { settingsErrorCodes } from './settings.error';
import { SettingsService } from './settings.service';
import { readSettingsRevision } from './settings-revision';
import { resetSettingsSnapshots, setSharedSettingsSnapshotTtlMs } from './settings-snapshot';
import { resetCriticalSnapshots } from './settings-critical-snapshot';

/*
  W3.59 (`BA-settings-09`) against a real PostgreSQL.

  The unit spec proves the decisions; this one proves the *concurrency*: with two
  writers holding the same revision, exactly one commits and the other is told that
  its view is stale — with no row, no change-log entry and no realtime event from
  the loser. That is the finding's first acceptance criterion, and it is only
  observable against a database that really serialises the two transactions.
*/

const url = process.env.PRIVACY_IT_DATABASE_URL;
const describeIfDatabase = url ? describe : describe.skip;

describeIfDatabase('settings concurrency (W3.59)', () => {
  jest.setTimeout(120_000);
  let prismaA: PrismaClient;
  let prismaB: PrismaClient;
  let serviceA: SettingsService;
  let serviceB: SettingsService;
  const registry = createSettingsRegistry(applicationSettings);
  const keys = [settingKeys.publicBrandingAppName, settingKeys.publicBrandingSupportEmail];

  beforeAll(() => {
    prismaA = new PrismaClient({ adapter: new PrismaPg({ connectionString: url! }) });
    prismaB = new PrismaClient({ adapter: new PrismaPg({ connectionString: url! }) });
    serviceA = new SettingsService(registry, prismaA as unknown as PrismaService);
    serviceB = new SettingsService(registry, prismaB as unknown as PrismaService);
  });

  beforeEach(async () => {
    resetSettingsSnapshots();
    resetCriticalSnapshots();
    setSharedSettingsSnapshotTtlMs(5_000);
    await prismaA.appSetting.deleteMany({ where: { key: { in: keys } } });
    await prismaA.changeLog.deleteMany({
      where: { entityType: changeLogEntityTypes.setting, entityId: { in: keys } },
    });
  });

  afterAll(async () => {
    await prismaA.appSetting.deleteMany({ where: { key: { in: keys } } });
    await prismaA.changeLog.deleteMany({
      where: { entityType: changeLogEntityTypes.setting, entityId: { in: keys } },
    });
    await prismaA.$disconnect();
    await prismaB.$disconnect();
  });

  it('lets exactly one of two writers holding the same revision commit', async () => {
    const revision = await readSettingsRevision(prismaA as unknown as never);
    const mutation = { reason: 'W3.59 integracija', actorUserId: null };

    const [first, second] = await Promise.allSettled([
      serviceA.setSettingValue(settingKeys.publicBrandingAppName, 'Prvi', mutation, {
        expectedRevision: revision,
      }),
      serviceB.setSettingValue(settingKeys.publicBrandingAppName, 'Drugi', mutation, {
        expectedRevision: revision,
      }),
    ]);

    const outcomes = [first, second];
    expect(outcomes.filter((outcome) => outcome.status === 'fulfilled')).toHaveLength(1);
    const rejected = outcomes.find((outcome) => outcome.status === 'rejected');
    expect((rejected as PromiseRejectedResult).reason).toMatchObject({
      code: settingsErrorCodes.configStale,
    });

    // One value, one change-log row: the loser left nothing behind.
    const stored = await prismaA.appSetting.findUnique({
      where: { key: settingKeys.publicBrandingAppName },
      select: { value: true },
    });
    expect(['Prvi', 'Drugi']).toContain(stored?.value);
    const rows = await prismaA.changeLog.count({
      where: {
        entityType: changeLogEntityTypes.setting,
        entityId: settingKeys.publicBrandingAppName,
      },
    });
    expect(rows).toBe(1);
  });

  it('refuses a save whose preview revision is no longer current, writing nothing', async () => {
    const revision = await readSettingsRevision(prismaA as unknown as never);
    const preview = await serviceA.previewDependentResetsWithToken(
      settingKeys.privateEdgeExtensionEnabled,
      'admin-1',
    );
    expect(preview.token).toEqual(expect.any(String));

    // Another administrator saves between the preview and the confirmation.
    await serviceB.setSettingValue(
      settingKeys.publicBrandingSupportEmail,
      'korekcija@visokograd.example',
      { reason: 'W3.59 u međuvremenu', actorUserId: null },
      { expectedRevision: revision },
    );

    const error = await serviceA
      .setSettingValue(
        settingKeys.privateEdgeExtensionEnabled,
        false,
        { reason: 'W3.59 isključi modul', actorUserId: 'admin-1' },
        { resetDependents: true, previewToken: preview.token },
      )
      .catch((thrown: unknown) => thrown);

    expect(error).toMatchObject({ code: settingsErrorCodes.previewStale });
    const parentRow = await prismaA.appSetting.findUnique({
      where: { key: settingKeys.privateEdgeExtensionEnabled },
      select: { key: true },
    });
    expect(parentRow).toBeNull();
    const resetsWritten = await prismaA.changeLog.count({
      where: { entityType: changeLogEntityTypes.setting, causationId: { not: null } },
    });
    expect(resetsWritten).toBe(0);
  });
});
