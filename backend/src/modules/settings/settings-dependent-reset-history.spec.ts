import { randomBytes } from 'node:crypto';
import { Test } from '@nestjs/testing';
import { PrismaService } from '../../common/prisma/prisma.service';
import { createInMemorySettingsPrisma } from './create-in-memory-settings-prisma';
import { applicationSettings } from './definitions/application-settings';
import { createSettingsRegistry } from './registry/create-settings-registry';
import { definePrivateSetting, defineSecretSetting } from './registry/define-setting';
import { settingCategoryIds } from './setting-categories';
import { settingKeys } from './setting-keys';
import { SETTINGS_REGISTRY } from './settings.registry-token';
import { SettingsService } from './settings.service';
import type { SettingDefinition } from './settings.types';

jest.mock('../../common/prisma/prisma.service', () => ({
  PrismaService: class PrismaService {},
}));

process.env.SETTINGS_ENCRYPTION_KEY =
  process.env.SETTINGS_ENCRYPTION_KEY ?? randomBytes(32).toString('base64');

/**
 * W3.58 (`BA-settings-08`): a dependency reset is a change to *that key*.
 *
 * Before this package a reset existed only as a line in the parent entry's
 * `resetDependents` list. The history of the dependent key — the query an
 * administrator or an auditor actually makes — showed nothing: no actor, no
 * reason, no before/after, no way to tell which save did it. Now every reset key
 * gets its own entry that names its cause, its batch and the request, and keeps
 * the values redacted exactly like the parent's.
 */
describe('settings dependent reset history (W3.58, BA-settings-08)', () => {
  const mutation = { reason: 'turn the module off', actorUserId: 'admin-1' };

  const createHarness = async (
    definitions: readonly SettingDefinition[] = applicationSettings,
  ) => {
    const memory = createInMemorySettingsPrisma();
    const moduleRef = await Test.createTestingModule({
      providers: [
        SettingsService,
        {
          provide: SETTINGS_REGISTRY,
          useValue: createSettingsRegistry(definitions),
        },
        { provide: PrismaService, useValue: memory.prisma },
      ],
    }).compile();
    return { service: moduleRef.get(SettingsService), memory };
  };

  const parentKey = settingKeys.privateEdgeExtensionEnabled;

  it('writes one entry per reset key, each naming the entry that caused it', async () => {
    const { service, memory } = await createHarness();
    const preview = await service.previewDependentResets(parentKey);
    expect(preview.length).toBeGreaterThan(0);

    const result = await service.setSettingValue(parentKey, false, mutation, {
      resetDependents: true,
    });

    // The parent plus one entry per reset key — nothing else.
    expect(memory.changeLogs).toHaveLength(1 + result.resets.length);
    const parent = memory.changeLogs[0]!;
    expect(parent.entityId).toBe(parentKey);
    expect(parent.diff.after).toMatchObject({ batchId: result.batchId });

    const children = memory.changeLogs.slice(1);
    expect(children.map((child) => child.entityId)).toEqual(
      result.resets.map((reset) => reset.key),
    );
    for (const child of children) {
      expect(child).toMatchObject({
        reason: mutation.reason,
        actorUserId: mutation.actorUserId,
        // The row-level link: it survives any later rename of the parent key.
        causationId: parent.id,
        // The operation-level link: same request, same batch, same reason.
        requestId: result.requestId,
      });
      expect(child.diff.after).toMatchObject({
        causedBy: parentKey,
        batchId: result.batchId,
      });
      expect(child.diff.changes.map((change) => change.path)).toEqual(
        expect.arrayContaining(['/causedBy', '/batchId']),
      );
    }
  });

  it('records what the reset actually did to the dependent, before and after', async () => {
    const definitions: readonly SettingDefinition[] = [
      definePrivateSetting({
        key: 'test.batch.module.enabled',
        categoryId: settingCategoryIds.privateIntegrations,
        valueType: 'boolean',
        description: 'Module switch',
        isRequired: true,
        defaultValue: false,
      }),
      definePrivateSetting({
        key: 'test.batch.module.endpoint',
        categoryId: settingCategoryIds.privateIntegrations,
        valueType: 'string',
        description: 'Endpoint of the module',
        isRequired: false,
        // An empty default *is* the inactive state, so the reset returns this key
        // to it (a non-empty default would be `disable` instead).
        defaultValue: '',
        requires: [{ key: 'test.batch.module.enabled', equals: true }],
      }),
    ];
    const { service, memory } = await createHarness(definitions);
    await service.setSettingValues(
      [
        { key: 'test.batch.module.enabled', value: true },
        { key: 'test.batch.module.endpoint', value: 'https://tenant.example' },
      ],
      mutation,
    );

    const result = await service.setSettingValue(
      'test.batch.module.enabled',
      false,
      mutation,
      { resetDependents: true },
    );
    expect(result.resets).toEqual([
      {
        key: 'test.batch.module.endpoint',
        action: 'reset_to_default',
        value: '',
        causedBy: 'test.batch.module.enabled',
      },
    ]);

    const child = memory.changeLogs.at(-1)!;
    expect(child.entityId).toBe('test.batch.module.endpoint');
    expect(child.diff.action).toBe('update');
    // The history of the dependent key now says what it was and what it became.
    expect(child.diff.before).toMatchObject({
      key: 'test.batch.module.endpoint',
      value: 'https://tenant.example',
    });
    expect(child.diff.after).toMatchObject({
      key: 'test.batch.module.endpoint',
      value: '',
      causedBy: 'test.batch.module.enabled',
      batchId: result.batchId,
    });
    expect(child.diff.changes).toEqual(
      expect.arrayContaining([
        { path: '/value', op: 'replace' },
        { path: '/causedBy', op: 'add' },
      ]),
    );
  });

  it('erases a secret dependent with a `delete` that never holds its value', async () => {
    const definitions: readonly SettingDefinition[] = [
      definePrivateSetting({
        key: 'test.batch.integration',
        categoryId: settingCategoryIds.privateIntegrations,
        valueType: 'boolean',
        description: 'Integration switch',
        isRequired: true,
        defaultValue: false,
      }),
      defineSecretSetting({
        key: 'test.batch.integration.secret',
        categoryId: settingCategoryIds.privateIntegrations,
        valueType: 'string',
        description: 'Client secret',
        isRequired: false,
        requires: [{ key: 'test.batch.integration', equals: true }],
      }),
    ];
    const { service, memory } = await createHarness(definitions);
    await service.setSettingValues(
      [
        { key: 'test.batch.integration', value: true },
        { key: 'test.batch.integration.secret', value: 'vrijednost-koja-ne-smije-izaci' },
      ],
      mutation,
    );

    const result = await service.setSettingValue(
      'test.batch.integration',
      false,
      { ...mutation, reason: 'turn the integration off' },
      { resetDependents: true },
    );

    const erased = memory.changeLogs.at(-1)!;
    expect(erased).toMatchObject({
      entityId: 'test.batch.integration.secret',
      causationId: memory.changeLogs[2]!.id,
      requestId: result.requestId,
    });
    expect(erased.diff.action).toBe('delete');
    expect(erased.diff.after).toEqual({});
    // The value existed and no longer does; the entry says so without it.
    expect(erased.diff.before).toMatchObject({
      key: 'test.batch.integration.secret',
      visibility: 'secret',
      value: '[REDACTED]',
    });
    expect(JSON.stringify(memory.changeLogs)).not.toContain(
      'vrijednost-koja-ne-smije-izaci',
    );
  });

  it('does not write a batch id when nothing was reset', async () => {
    const { service, memory } = await createHarness();
    // Switching a module *on* strands nothing, so there is no family to group.
    await service.setSettingValue(settingKeys.privateNotificationsEmailEnabled, true, mutation, {
      resetDependents: true,
    });
    expect(memory.changeLogs).toHaveLength(1);
    expect(memory.changeLogs[0]!.diff.after).not.toHaveProperty('batchId');
  });

  it('keeps the batch and the request across two parents in one save', async () => {
    const { service, memory } = await createHarness();
    const result = await service.setSettingValues(
      [
        { key: settingKeys.privateEdgeExtensionEnabled, value: false },
        { key: settingKeys.publicBrandingOrganizationName, value: 'Visoko Grad' },
      ],
      mutation,
      { resetDependents: true },
    );
    expect(result.resets.length).toBeGreaterThan(0);

    // Every row of the save — both parents and every child — shares one batch.
    for (const entry of memory.changeLogs) {
      expect(entry.requestId).toBe(result.requestId);
    }
    const withBatch = memory.changeLogs.filter(
      (entry) => (entry.diff.after as { readonly batchId?: string }).batchId !== undefined,
    );
    expect(withBatch.length).toBe(1 + result.resets.length);
    for (const entry of withBatch) {
      expect(entry.diff.after).toMatchObject({ batchId: result.batchId });
    }
    // The plain key that reset nothing carries no batch: it belongs to no family.
    expect(
      memory.changeLogs.find(
        (entry) => entry.entityId === settingKeys.publicBrandingOrganizationName,
      )?.diff.after,
    ).not.toHaveProperty('batchId');
  });

  it('answers the question the audit asks: by reset key, who and why', async () => {
    const { service, memory } = await createHarness();
    const result = await service.setSettingValue(parentKey, false, mutation, {
      resetDependents: true,
    });
    const resetKey = result.resets[0]!.key;
    const row = memory.changeLogs.find((entry) => entry.entityId === resetKey)!;
    const parent = memory.changeLogs.find((entry) => entry.id === row.causationId)!;

    expect({
      actorUserId: row.actorUserId,
      reason: row.reason,
      requestId: row.requestId,
      batchId: (row.diff.after as { readonly batchId?: string }).batchId,
      causedBy: (row.diff.after as { readonly causedBy?: string }).causedBy,
    }).toEqual({
      actorUserId: 'admin-1',
      reason: mutation.reason,
      requestId: result.requestId,
      batchId: result.batchId,
      causedBy: parentKey,
    });
    // The link is a row, and that row is the parent's own entry.
    expect(parent.entityId).toBe(parentKey);
    expect(parent.diff.after).toMatchObject({
      resetDependents: expect.arrayContaining([{ key: resetKey, action: expect.any(String) }]),
    });
  });
});
