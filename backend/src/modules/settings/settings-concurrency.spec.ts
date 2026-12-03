import { ConflictException } from '@nestjs/common';
import { applicationSettings } from './definitions/application-settings';
import { createInMemorySettingsPrisma } from './create-in-memory-settings-prisma';
import { createSettingsRegistry } from './registry/create-settings-registry';
import { mapSettingsError } from './map-settings-error';
import { settingKeys } from './setting-keys';
import { SettingsError, settingsErrorCodes } from './settings.error';
import { SettingsService } from './settings.service';
import type { PrismaService } from '../../common/prisma/prisma.service';

/*
  W3.26 (`BA-settings-03`). Two properties, both about the write gate:

  1. the lock is taken *before* the state is read, so the verification cannot
     be overtaken by a commit it never saw;
  2. a caller that decided on a revision which has moved gets `CONFIG_STALE`
     and leaves the configuration untouched.
*/

const registry = createSettingsRegistry(applicationSettings);
const mutation = { reason: 'concurrency proof', actorUserId: 'admin-1' };

function instrumented(memory: ReturnType<typeof createInMemorySettingsPrisma>) {
  const order: string[] = [];
  const transaction = {
    ...memory.prisma,
    $queryRaw: async (strings: TemplateStringsArray) => {
      order.push(`sql:${strings.join('?').replace(/\s+/g, ' ').trim().slice(0, 20)}`);
      return [{ revision: 1n }];
    },
    appSetting: {
      ...memory.prisma.appSetting,
      findMany: async (args: unknown) => {
        order.push('read:appSetting');
        return (memory.prisma.appSetting.findMany as (input: unknown) => Promise<unknown>)(args);
      },
    },
  };
  const prisma = {
    ...memory.prisma,
    $transaction: async (work: (client: unknown) => Promise<unknown>) => work(transaction),
  } as unknown as PrismaService;
  return { prisma, order };
}

describe('settings concurrency (W3.26, BA-settings-03)', () => {
  it('takes the config lock before reading any setting', async () => {
    const memory = createInMemorySettingsPrisma();
    const { prisma, order } = instrumented(memory);
    const service = new SettingsService(registry, prisma);

    await service.setSettingValue(settingKeys.publicBrandingAppName, 'Zaključano', mutation);

    expect(order[0]).toContain('sql:SELECT "revision"');
    expect(order).toContain('read:appSetting');
    expect(order.indexOf(order[0])).toBeLessThan(order.indexOf('read:appSetting'));
  });

  it('refuses a write decided on a revision that has moved, and writes nothing', async () => {
    const memory = createInMemorySettingsPrisma();
    const service = new SettingsService(registry, memory.prisma as unknown as PrismaService);

    const first = await service.setSettingValue(
      settingKeys.publicBrandingAppName,
      'Prva',
      mutation,
    );
    // The second administrator loaded the screen at revision one below.
    const staleRevision = first.revision - 1n;

    const refusal = await service
      .setSettingValue(settingKeys.publicMaintenanceEnabled, true, mutation, {
        expectedRevision: staleRevision,
      })
      .catch((error: unknown) => error);

    expect(refusal).toBeInstanceOf(SettingsError);
    expect((refusal as SettingsError).code).toBe(settingsErrorCodes.configStale);
    expect((refusal as SettingsError).details).toEqual({
      expectedRevision: String(staleRevision),
      actualRevision: String(first.revision),
      retryable: true,
    });
    // Nothing moved: no row, no revision, no change log entry.
    expect(await service.readRevision()).toBe(first.revision);
    expect(memory.getStored(settingKeys.publicMaintenanceEnabled)).toBeUndefined();
    expect(memory.changeLogs).toHaveLength(1);
  });

  it('accepts the write when the caller is current, and reports the new revision', async () => {
    const memory = createInMemorySettingsPrisma();
    const service = new SettingsService(registry, memory.prisma as unknown as PrismaService);

    const current = await service.readRevision();
    const saved = await service.setSettingValues(
      [
        { key: settingKeys.privateAnnouncementsEnabled, value: true },
        { key: settingKeys.privateAnnouncementsAgentsMayPublish, value: true },
      ],
      mutation,
      { expectedRevision: current },
    );

    expect(saved.revision).toBe(current + 1n);
    // One revision for the pair: a parent and its dependent saved together are
    // one change, which is the whole reason the lock is per config domain.
    expect(memory.changeLogs).toHaveLength(2);
  });

  it('maps the conflict to 409 with the code the screen keys on', async () => {
    const memory = createInMemorySettingsPrisma();
    const service = new SettingsService(registry, memory.prisma as unknown as PrismaService);
    await service.setSettingValue(settingKeys.publicBrandingAppName, 'Prva', mutation);

    const refusal = await service
      .setSettingValue(settingKeys.publicBrandingAppName, 'Druga', mutation, {
        expectedRevision: 1n,
      })
      .catch((error: unknown) => error);

    const mapped = mapSettingsError(refusal);
    expect(mapped).toBeInstanceOf(ConflictException);
    expect(mapped.getStatus()).toBe(409);
    expect(mapped.getResponse()).toMatchObject({
      code: 'CONFIG_STALE',
      details: { retryable: true },
    });
    // 400 is for "your input is wrong"; this input was right when it was read.
    expect(mapped.getStatus()).not.toBe(400);
  });
});
