import { randomUUID } from 'node:crypto';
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
import { SettingsService } from './settings.service';
import { resetSettingsSnapshots, setSharedSettingsSnapshotTtlMs } from './settings-snapshot';
import { resetCriticalSnapshots } from './settings-critical-snapshot';

/*
  W3.58 (`BA-settings-08`) against a real PostgreSQL.

  The unit specs prove the decisions. This one proves the thing only the database
  can: the reset really has its **own row** in the change log, and the audit read
  path returns it with the cause and the batch — the query an administrator or an
  auditor makes when asking "who switched this key off, and as part of what?".
*/

const url = process.env.PRIVACY_IT_DATABASE_URL;
const describeIfDatabase = url ? describe : describe.skip;

describeIfDatabase('settings dependent reset history (W3.58)', () => {
  jest.setTimeout(120_000);
  let prisma: PrismaClient;
  let service: SettingsService;
  const registry = createSettingsRegistry(applicationSettings);
  const parentKey = settingKeys.privateEdgeExtensionEnabled;
  const affectedKeys = [
    parentKey,
    settingKeys.privateEdgeExtensionWsEnabled,
    settingKeys.privateEdgeExtensionRemoteEnabled,
    settingKeys.privateEdgeExtensionKillSwitchEnabled,
  ];

  beforeAll(() => {
    prisma = new PrismaClient({ adapter: new PrismaPg({ connectionString: url! }) });
    service = new SettingsService(registry, prisma as unknown as PrismaService);
  });

  beforeEach(async () => {
    resetSettingsSnapshots();
    resetCriticalSnapshots();
    setSharedSettingsSnapshotTtlMs(5_000);
    await prisma.appSetting.deleteMany({ where: { key: { in: affectedKeys } } });
    await deleteChangeLogRows(prisma as never, {
      where: { entityType: changeLogEntityTypes.setting, entityId: { in: affectedKeys } },
    });
  });

  afterAll(async () => {
    await prisma.appSetting.deleteMany({ where: { key: { in: affectedKeys } } });
    await deleteChangeLogRows(prisma as never, {
      where: { entityType: changeLogEntityTypes.setting, entityId: { in: affectedKeys } },
    });
    await prisma.$disconnect();
  });

  it('gives every reset its own row, and the reader returns its cause and batch', async () => {
    const requestId = `it-reset-${randomUUID()}`;
    const result = await runWithRequestId(requestId, () =>
      service.setSettingValue(
        parentKey,
        false,
        { reason: 'W3.58 integracija: isključi modul', actorUserId: null },
        { resetDependents: true },
      ),
    );
    expect(result.resets.length).toBeGreaterThan(0);

    const rows = await prisma.changeLog.findMany({
      where: {
        entityType: changeLogEntityTypes.setting,
        entityId: { in: result.resets.map((reset) => reset.key) },
      },
      select: { id: true, entityId: true, requestId: true, causationId: true, diff: true },
    });
    // One row per reset key — not a single parent row listing them all.
    expect(rows.map((row) => row.entityId).sort()).toEqual(
      result.resets.map((reset) => reset.key).sort(),
    );
    const parentRow = await prisma.changeLog.findFirst({
      where: { entityType: changeLogEntityTypes.setting, entityId: parentKey },
      select: { id: true },
    });
    expect(parentRow).not.toBeNull();

    for (const row of rows) {
      expect(row.requestId).toBe(requestId);
      expect(row.causationId).toBe(parentRow!.id);
      expect((row.diff as { readonly after?: { readonly batchId?: string } }).after?.batchId).toBe(
        result.batchId,
      );
    }

    // The audit read path answers the incident question in one query.
    const resetKey = result.resets[0]!.key;
    const page = await listChangeLogPage(prisma as unknown as PrismaService, {
      entityType: changeLogEntityTypes.setting,
      entityId: resetKey,
      take: 10,
    });
    const entry = page.items.find((item) => item.entityId === resetKey)!;
    expect(entry).toMatchObject({
      requestId,
      causationId: parentRow!.id,
      causedBy: parentKey,
      batchId: result.batchId,
      // The reason the administrator typed is on the child, not only on the parent.
      reason: 'W3.58 integracija: isključi modul',
    });
    expect(entry.diff?.after).toMatchObject({ causedBy: parentKey });
  });

  it('keeps the parent summary in step with the rows it now writes', async () => {
    const result = await service.setSettingValue(
      parentKey,
      false,
      { reason: 'W3.58 integracija: sažetak', actorUserId: null },
      { resetDependents: true },
    );
    const parentRow = await prisma.changeLog.findFirst({
      where: { entityType: changeLogEntityTypes.setting, entityId: parentKey },
      select: { diff: true },
    });
    const after = (parentRow!.diff as { readonly after?: { readonly resetDependents?: unknown } })
      .after;
    expect(after?.resetDependents).toEqual(
      result.resets.map((reset) => ({ key: reset.key, action: reset.action })),
    );
  });
});
