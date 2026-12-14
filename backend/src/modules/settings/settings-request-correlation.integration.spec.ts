import { randomBytes, randomUUID } from 'node:crypto';
import { PrismaPg } from '@prisma/adapter-pg';
import { PrismaClient } from '../../generated/prisma/client';
import type { PrismaService } from '../../common/prisma/prisma.service';
import { runWithRequestId } from '../../common/request-context/request-context.storage';
import { changeLogEntityTypes } from '../change-log/change-log.constants';
import { deleteChangeLogRows } from '../change-log/delete-change-log-rows';
import { listChangeLogPage } from '../change-log/list-change-logs';
import { applicationSettings } from './definitions/application-settings';
import { createSettingsRegistry } from './registry/create-settings-registry';
import { settingKeys } from './setting-keys';
import { newSettingsCorrelationId } from './settings-mutation-correlation';
import { SettingsService } from './settings.service';
import { resetSettingsSnapshots, setSharedSettingsSnapshotTtlMs } from './settings-snapshot';
import { resetCriticalSnapshots } from './settings-critical-snapshot';

/*
  W3.57 (`BA-settings-07`) against a real PostgreSQL.

  The unit spec proves the wiring; this one proves the two things only the
  database can: the `requestId` column really holds the id the operation used
  (not just the object this process passed around), and the audit read path — the
  one an operator uses during an incident — returns the same id for a settings
  row, so an HTTP request, a CLI pack and a `delete` can be joined to the log.
*/

const url = process.env.PRIVACY_IT_DATABASE_URL;
const describeIfDatabase = url ? describe : describe.skip;

process.env.SETTINGS_ENCRYPTION_KEY =
  process.env.SETTINGS_ENCRYPTION_KEY ?? randomBytes(32).toString('base64');

describeIfDatabase('settings request correlation (W3.57)', () => {
  jest.setTimeout(120_000);
  let prisma: PrismaClient;
  let service: SettingsService;
  const registry = createSettingsRegistry(applicationSettings);
  const keys = [
    settingKeys.publicBrandingAppName,
    settingKeys.privateSmtpPassword,
    settingKeys.publicBrandingSupportEmail,
  ];

  beforeAll(() => {
    prisma = new PrismaClient({ adapter: new PrismaPg({ connectionString: url! }) });
    service = new SettingsService(registry, prisma as unknown as PrismaService);
  });

  beforeEach(async () => {
    resetSettingsSnapshots();
    resetCriticalSnapshots();
    setSharedSettingsSnapshotTtlMs(5_000);
    await prisma.appSetting.deleteMany({ where: { key: { in: keys } } });
    await deleteChangeLogRows(prisma as never, {
      where: { entityType: changeLogEntityTypes.setting, entityId: { in: keys } },
    });
  });

  afterAll(async () => {
    await prisma.appSetting.deleteMany({ where: { key: { in: keys } } });
    await deleteChangeLogRows(prisma as never, {
      where: { entityType: changeLogEntityTypes.setting, entityId: { in: keys } },
    });
    await prisma.$disconnect();
  });

  const readRows = (key: string) =>
    listChangeLogPage(prisma as unknown as PrismaService, {
      entityType: changeLogEntityTypes.setting,
      entityId: key,
      take: 20,
    });

  it('stores the ambient HTTP request id on the row and returns it from the audit read', async () => {
    const requestId = `it-request-${randomUUID()}`;
    const mutation = { reason: 'W3.57 integracija', actorUserId: null };

    const result = await runWithRequestId(requestId, () =>
      service.setSettingValue(settingKeys.publicBrandingAppName, 'Korelacija A', mutation),
    );
    expect(result.requestId).toBe(requestId);

    const stored = await prisma.changeLog.findFirst({
      where: {
        entityType: changeLogEntityTypes.setting,
        entityId: settingKeys.publicBrandingAppName,
      },
      select: { requestId: true },
    });
    expect(stored?.requestId).toBe(requestId);

    const page = await readRows(settingKeys.publicBrandingAppName);
    expect(page.items[0]?.requestId).toBe(requestId);
  });

  it('gives a CLI pack one id across its rows, and a `clear` the same id', async () => {
    const packId = newSettingsCorrelationId('cli');
    const mutation = {
      reason: 'W3.57 CLI pack',
      actorUserId: null,
      requestId: packId,
    };

    await service.setSettingValues(
      [
        { key: settingKeys.publicBrandingAppName, value: 'Korelacija B' },
        { key: settingKeys.privateSmtpPassword, value: 'tajna-lozinka-w357' },
      ],
      mutation,
    );

    const rows = await prisma.changeLog.findMany({
      where: {
        entityType: changeLogEntityTypes.setting,
        entityId: { in: [settingKeys.publicBrandingAppName, settingKeys.privateSmtpPassword] },
      },
      select: { entityId: true, requestId: true },
    });
    expect(rows).toHaveLength(2);
    expect(rows.map((row) => row.requestId)).toEqual([packId, packId]);

    const cleared = await service.applySettingCommands(
      [{ key: settingKeys.privateSmtpPassword, action: 'clear' }],
      { ...mutation, reason: 'W3.57 clear' },
    );
    expect(cleared.requestId).toBe(packId);
    const page = await readRows(settingKeys.privateSmtpPassword);
    expect(page.items[0]).toMatchObject({ requestId: packId, diff: { action: 'delete' } });
    // The change log proves the erasure without holding the credential.
    expect(JSON.stringify(page.items[0])).not.toContain('tajna-lozinka-w357');
  });

  it('never writes a null request id, even with no request and no explicit id', async () => {
    const result = await service.setSettingValue(
      settingKeys.publicBrandingSupportEmail,
      'korelacija@visokograd.example',
      { reason: 'W3.57 bez zahtjeva', actorUserId: null },
    );
    expect(result.requestId).toMatch(/^settings-/u);
    const stored = await prisma.changeLog.findFirst({
      where: {
        entityType: changeLogEntityTypes.setting,
        entityId: settingKeys.publicBrandingSupportEmail,
      },
      select: { requestId: true },
    });
    expect(stored?.requestId).toBe(result.requestId);
  });
});
