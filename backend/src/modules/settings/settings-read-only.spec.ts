import { ForbiddenException } from '@nestjs/common';
import type { AuthenticatedHttpRequest } from '../authentication/authenticated-request';
import { applicationSettings } from './definitions/application-settings';
import { installStepSkippedKeys } from './setting-keys';
import { listSettingsRegistry } from './list-settings-registry';
import { createInMemorySettingsPrisma } from './create-in-memory-settings-prisma';
import { createSettingsRegistry } from './registry/create-settings-registry';
import { settingKeys } from './setting-keys';
import { SettingsController } from './settings.controller';
import { settingsErrorCodes } from './settings.error';
import { SettingsService } from './settings.service';
import { isWorkflowOwned } from './settings-write-policy';

jest.mock('../../common/prisma/prisma.service', () => ({
  PrismaService: class PrismaService {},
}));

/**
 * W3.55 (`BA-settings-04`): `readOnly` was UI metadata. The finding is closed when
 * a direct API client — the case the screen never shows — gets a stable refusal and
 * the install workflow still writes its own keys with the source in the log.
 */
describe('settings write policy (W3.55, BA-settings-04)', () => {
  const registry = createSettingsRegistry(applicationSettings);
  const installKey = settingKeys.privateInstallBlueprint;
  const editableKey = settingKeys.publicBrandingOrganizationName;

  const createService = () => {
    const memory = createInMemorySettingsPrisma();
    const service = new SettingsService(
      registry,
      memory.prisma as never,
    );
    return { service, memory };
  };

  const request = { user: { subjectId: 'admin-1' } } as unknown as AuthenticatedHttpRequest;

  it('marks exactly the install-owned keys as workflow-owned', () => {
    const workflow = applicationSettings.filter(isWorkflowOwned).map((definition) => definition.key);
    expect(workflow).toEqual(
      expect.arrayContaining([installStepSkippedKeys.slaReview, installKey]),
    );
    // Nothing outside `private.install.*` is workflow-owned: configuration an
    // administrator legitimately owns must stay editable.
    expect(workflow.filter((key) => !key.startsWith('private.install.'))).toEqual([]);
    const editable = applicationSettings.filter((definition) => !isWorkflowOwned(definition));
    expect(editable.map((definition) => definition.key)).toContain(editableKey);
  });

  it('reports the same fact to the screen: readOnly and writePolicy agree', async () => {
    const { service, memory } = createService();
    const listing = await listSettingsRegistry(memory.prisma as never, registry);
    const byKey = new Map(listing.map((entry) => [entry.key, entry]));
    expect(byKey.get(installKey)).toMatchObject({ readOnly: true, writePolicy: 'workflow' });
    expect(byKey.get(editableKey)).toMatchObject({ readOnly: false, writePolicy: 'registry' });
    // The UI flag is derived from the policy, never typed twice.
    for (const entry of listing) {
      expect(entry.readOnly).toBe(entry.writePolicy === 'workflow');
    }
    expect(service).toBeDefined();
  });

  it('refuses a direct write of an install-owned key and writes nothing', async () => {
    const { service, memory } = createService();
    const error = await service
      .setSettingValue(installKey, 'itServiceDesk', {
        reason: 'ručna izmjena',
        actorUserId: 'admin-1',
      })
      .catch((thrown: unknown) => thrown);
    expect(error).toMatchObject({
      code: settingsErrorCodes.readOnly,
      details: { keys: [installKey], writePolicy: 'workflow', source: 'admin' },
    });
    expect(memory.getStored(installKey)).toBeUndefined();
    expect(memory.changeLogs).toHaveLength(0);
  });

  it('refuses the whole batch, so the editable half is not written either', async () => {
    const { service, memory } = createService();
    const error = await service
      .setSettingValues(
        [
          { key: editableKey, value: 'Visoko Grad' },
          { key: installKey, value: 'itServiceDesk' },
        ],
        { reason: 'batch', actorUserId: 'admin-1' },
      )
      .catch((thrown: unknown) => thrown);
    expect(error).toMatchObject({ code: settingsErrorCodes.readOnly });
    // All-or-nothing: the valid key in the same request stays unwritten too.
    expect(memory.getStored(editableKey)).toBeUndefined();
    expect(memory.getStored(installKey)).toBeUndefined();
  });

  it('lets the install workflow write and records the source in the change log', async () => {
    const { service, memory } = createService();
    await service.setSettingValue(
      installKey,
      'itServiceDesk',
      { reason: 'install_wizard', actorUserId: 'admin-1' },
      { source: 'install' },
    );
    expect(memory.getStored(installKey)).toBeDefined();
    const entry = memory.changeLogs.at(-1);
    expect(entry?.diff.after).toMatchObject({ writeSource: 'install' });
    // The provenance is a diff line too, so a reader of `changes` sees it.
    expect(entry?.diff.changes.map((change) => change.path)).toContain('/writeSource');
  });

  it('keeps an ordinary administrator write unchanged (no provenance field)', async () => {
    const { service, memory } = createService();
    await service.setSettingValue(editableKey, 'Visoko Grad', {
      reason: 'ime organizacije',
      actorUserId: 'admin-1',
    });
    const entry = memory.changeLogs.at(-1);
    expect(entry?.diff.after).not.toHaveProperty('writeSource');
    expect(entry?.diff.changes.map((change) => change.path)).not.toContain('/writeSource');
  });

  it('answers the HTTP surface with 403 SETTING_READ_ONLY on both routes', async () => {
    const { service } = createService();
    const controller = new SettingsController(service);
    const single = await controller
      .updateSetting({ key: installKey, value: 'full', reason: 'ručna izmjena' }, request)
      .catch((thrown: unknown) => thrown);
    expect(single).toBeInstanceOf(ForbiddenException);
    expect((single as ForbiddenException).getStatus()).toBe(403);
    expect((single as ForbiddenException).getResponse()).toMatchObject({
      code: settingsErrorCodes.readOnly,
      details: { keys: [installKey] },
    });

    const batch = await controller
      .updateSettingsBatch(
        {
          entries: [
            { key: editableKey, value: 'Visoko Grad' },
            { key: settingKeys.privateInstallProfile, value: 'full' },
          ],
          reason: 'batch iz klijenta',
        },
        request,
      )
      .catch((thrown: unknown) => thrown);
    expect(batch).toBeInstanceOf(ForbiddenException);
    expect((batch as ForbiddenException).getStatus()).toBe(403);
  });

  it('still saves an editable key through the same controller', async () => {
    const { service, memory } = createService();
    const controller = new SettingsController(service);
    const response = await controller.updateSetting(
      { key: editableKey, value: 'Visoko Grad', reason: 'ime organizacije' },
      request,
    );
    expect(response.updatedKeys).toEqual([editableKey]);
    expect(memory.getStored(editableKey)).toMatchObject({ value: 'Visoko Grad' });
  });
});
