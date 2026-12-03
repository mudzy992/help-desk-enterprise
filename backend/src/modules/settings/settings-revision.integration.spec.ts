import { PrismaPg } from '@prisma/adapter-pg';
import { PrismaClient } from '../../generated/prisma/client';
import type { PrismaService } from '../../common/prisma/prisma.service';
import { runWithRequestId } from '../../common/request-context/request-context.storage';
import { applicationSettings } from './definitions/application-settings';
import { createSettingsRegistry } from './registry/create-settings-registry';
import { settingKeys } from './setting-keys';
import { SettingsService } from './settings.service';
import { readSettingsRevision, settingsRevisionId } from './settings-revision';
import { resetSettingsSnapshots, setSharedSettingsSnapshotTtlMs } from './settings-snapshot';
import { resetCriticalSnapshots } from './settings-critical-snapshot';

/*
  W3.25 (`BA-settings-02`) against a real PostgreSQL.

  The unit specs prove the decisions; this one proves the two things only the
  database can: the revision really moves inside the same commit as the row, and
  a security-critical value written by **another** connection is what the next
  request sees, even though the settings listing is cached for a minute.
*/

const url = process.env.PRIVACY_IT_DATABASE_URL;
const describeIfDatabase = url ? describe : describe.skip;

describeIfDatabase('settings revision and critical freshness (W3.25)', () => {
  jest.setTimeout(120_000);
  let prisma: PrismaClient;
  let service: SettingsService;
  const registry = createSettingsRegistry(applicationSettings);
  const mutation = { reason: 'W3.25 integration proof', actorUserId: null };

  beforeAll(() => {
    prisma = new PrismaClient({ adapter: new PrismaPg({ connectionString: url! }) });
    service = new SettingsService(registry, prisma as unknown as PrismaService);
  });

  beforeEach(async () => {
    resetSettingsSnapshots();
    resetCriticalSnapshots();
    setSharedSettingsSnapshotTtlMs(60_000);
    await prisma.appSetting.deleteMany({
      where: {
        key: {
          in: [
            settingKeys.privateReadOnlyModeEnabled,
            settingKeys.publicBrandingAppName,
          ],
        },
      },
    });
  });

  afterAll(async () => {
    await prisma.appSetting.deleteMany({
      where: {
        key: {
          in: [
            settingKeys.privateReadOnlyModeEnabled,
            settingKeys.publicBrandingAppName,
          ],
        },
      },
    });
    setSharedSettingsSnapshotTtlMs(5_000);
    await prisma.$disconnect();
  });

  it('bumps one revision per commit, in the same transaction as the row', async () => {
    const before = await readSettingsRevision(prisma as unknown as Parameters<typeof readSettingsRevision>[0]);

    await service.setSettingValue(settingKeys.publicBrandingAppName, 'Revizija A', mutation);
    const afterFirst = await readSettingsRevision(prisma as unknown as Parameters<typeof readSettingsRevision>[0]);
    expect(afterFirst).toBe(before + 1n);

    const batch = await service.setSettingValues(
      [
        { key: settingKeys.publicBrandingAppName, value: 'Revizija B' },
        { key: settingKeys.privateReadOnlyModeEnabled, value: false },
      ],
      mutation,
    );
    expect(batch.revision).toBe(afterFirst + 1n);
    const stored = await prisma.configRevision.findUnique({
      where: { id: settingsRevisionId },
      select: { revision: true },
    });
    expect(stored?.revision).toBe(afterFirst + 1n);
  });

  it('serves a critical value written over another connection on the very next request', async () => {
    // A warm cache holds the registry default (read-only mode on) for a minute.
    expect(
      await runWithRequestId('warm', () =>
        service.getSetting(settingKeys.privateReadOnlyModeEnabled),
      ),
    ).toBe(true);

    // Another instance - simulated by a second client, i.e. another connection -
    // commits the change without telling anyone.
    const other = new PrismaClient({ adapter: new PrismaPg({ connectionString: url! }) });
    try {
      await other.appSetting.upsert({
        where: { key: settingKeys.privateReadOnlyModeEnabled },
        create: {
          key: settingKeys.privateReadOnlyModeEnabled,
          value: false,
          scope: 'PRIVATE',
          isSecret: false,
          description: 'W3.25 integration proof',
        },
        update: { value: false },
      });
    } finally {
      await other.$disconnect();
    }

    expect(
      await runWithRequestId('after', () =>
        service.getSetting(settingKeys.privateReadOnlyModeEnabled),
      ),
    ).toBe(false);
  });
});
