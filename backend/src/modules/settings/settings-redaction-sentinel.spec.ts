import { randomBytes } from 'node:crypto';
import { BadRequestException } from '@nestjs/common';
import type { AuthenticatedHttpRequest } from '../authentication/authenticated-request';
import { createInMemorySettingsPrisma } from './create-in-memory-settings-prisma';
import { applicationSettings } from './definitions/application-settings';
import { listSettingsRegistry } from './list-settings-registry';
import { createSettingsRegistry } from './registry/create-settings-registry';
import { settingKeys } from './setting-keys';
import { SettingsController } from './settings.controller';
import { settingsErrorCodes } from './settings.error';
import { redactedSecretPlaceholder } from './settings.redaction';
import { SettingsService } from './settings.service';
import type { SettingsRegistry } from './settings.types';

jest.mock('../../common/prisma/prisma.service', () => ({
  PrismaService: class PrismaService {},
}));

// W3.24: a secret row is ciphertext on the way in, so the double needs the key the
// production container has. It is generated per run — the assertions are about
// "the stored bytes did not change", not about a pinned value.
process.env.SETTINGS_ENCRYPTION_KEY =
  process.env.SETTINGS_ENCRYPTION_KEY ?? randomBytes(32).toString('base64');

/**
 * W3.56 (`BA-settings-06`): the registry read answers a stored secret with
 * `[REDACTED]`. The finding is closed when that marker can never be *written* as
 * a value, and when a read-modify-write client has an explicit way to say
 * "leave this one alone" (or "erase it") instead of echoing it back.
 */
describe('settings redaction sentinel (W3.56, BA-settings-06)', () => {
  const registry: SettingsRegistry = createSettingsRegistry(applicationSettings);
  const secretKey = settingKeys.privateSmtpPassword;
  const plainKey = settingKeys.publicBrandingOrganizationName;
  const request = { user: { subjectId: 'admin-1' } } as unknown as AuthenticatedHttpRequest;

  const createService = () => {
    const memory = createInMemorySettingsPrisma();
    const service = new SettingsService(registry, memory.prisma as never);
    return { service, memory, controller: new SettingsController(service) };
  };

  const reason = { reason: 'izmjena lozinke SMTP-a', actorUserId: 'admin-1' };

  it('reads a secret back as the placeholder, never as the value', async () => {
    const { service, memory } = createService();
    await service.setSettingValue(secretKey, 'tajna-lozinka-1', reason);
    const listing = await listSettingsRegistry(memory.prisma as never, registry);
    expect(listing.find((entry) => entry.key === secretKey)).toMatchObject({
      visibility: 'secret',
      value: redactedSecretPlaceholder,
      isSet: true,
    });
  });

  it('refuses the placeholder as a secret value and writes nothing', async () => {
    const { service, memory } = createService();
    const error = await service
      .setSettingValue(secretKey, redactedSecretPlaceholder, reason)
      .catch((thrown: unknown) => thrown);
    expect(error).toMatchObject({
      code: settingsErrorCodes.valueReserved,
      details: { key: secretKey, reservedValue: redactedSecretPlaceholder },
    });
    expect(memory.getStored(secretKey)).toBeUndefined();
    expect(memory.changeLogs).toHaveLength(0);
  });

  it('refuses the placeholder for a plain key too — one rule, not one per visibility', async () => {
    const { service, memory } = createService();
    await expect(
      service.setSettingValue(plainKey, redactedSecretPlaceholder, reason),
    ).rejects.toMatchObject({ code: settingsErrorCodes.valueReserved });
    expect(memory.getStored(plainKey)).toBeUndefined();
  });

  it('accepts a round-trip with `unchanged` and keeps the stored secret byte-identical', async () => {
    const { service, memory } = createService();
    await service.setSettingValue(secretKey, 'tajna-lozinka-1', reason);
    const before = memory.getStored(secretKey)?.value;
    const listing = await listSettingsRegistry(memory.prisma as never, registry);
    const echoed = listing
      .filter((entry) => entry.key === secretKey || entry.key === plainKey)
      .map((entry) =>
        entry.visibility === 'secret'
          ? { key: entry.key, action: 'unchanged' as const }
          : { key: entry.key, value: 'Visoko Grad' },
      );

    const result = await service.applySettingCommands(echoed, {
      reason: 'snimak ekrana',
      actorUserId: 'admin-1',
    });
    expect(result.unchangedKeys).toEqual([secretKey]);
    expect(result.updatedKeys).toEqual([plainKey]);
    // The envelope is untouched — not re-encrypted, not replaced by the marker.
    expect(memory.getStored(secretKey)?.value).toBe(before);
    expect(memory.getStored(secretKey)?.value).not.toBe(redactedSecretPlaceholder);
  });

  it('clears a secret: the row goes away and the log says `delete`, not `update`', async () => {
    const { service, memory } = createService();
    await service.setSettingValue(secretKey, 'tajna-lozinka-1', reason);
    const stored = memory.getStored(secretKey)?.value;
    const result = await service.applySettingCommands(
      [{ key: secretKey, action: 'clear' }],
      { reason: 'lozinka više ne postoji', actorUserId: 'admin-1' },
    );
    expect(result.clearedKeys).toEqual([secretKey]);
    expect(memory.getStored(secretKey)).toBeUndefined();
    const entry = memory.changeLogs.at(-1);
    expect(entry?.diff.action).toBe('delete');
    expect(entry?.diff.after).toEqual({});
    // The entry keeps proof that *something* existed, without the secret.
    expect(entry?.diff.before).toMatchObject({ key: secretKey, value: redactedSecretPlaceholder });
    expect(JSON.stringify(entry?.diff)).not.toContain(String(stored));
    const listing = await listSettingsRegistry(memory.prisma as never, registry);
    expect(listing.find((row) => row.key === secretKey)).toMatchObject({
      value: null,
      isSet: false,
    });
  });

  it('treats clearing a key with no stored row as a no-op, not an audit entry', async () => {
    const { service, memory } = createService();
    const result = await service.applySettingCommands(
      [{ key: secretKey, action: 'clear' }],
      { reason: 'idempotentni retry', actorUserId: 'admin-1' },
    );
    expect(result.clearedKeys).toEqual([]);
    expect(memory.changeLogs).toHaveLength(0);
  });

  it.each([
    ['replace without a value', { key: secretKey, action: 'replace' as const }, 'value_required'],
    [
      'clear with a value',
      { key: secretKey, action: 'clear' as const, value: 'x' },
      'value_not_allowed',
    ],
    [
      'unchanged with a value',
      { key: secretKey, action: 'unchanged' as const, value: 'x' },
      'value_not_allowed',
    ],
  ])('refuses a contradictory command: %s', async (_label, command, expected) => {
    const { service, memory } = createService();
    await expect(
      service.applySettingCommands([command], { reason: 'pogrešna komanda', actorUserId: 'admin-1' }),
    ).rejects.toMatchObject({
      code: settingsErrorCodes.commandInvalid,
      details: { key: secretKey, reason: expected },
    });
    expect(memory.getStored(secretKey)).toBeUndefined();
  });

  it('writes nothing when a batch mixes a valid value with the placeholder', async () => {
    const { service, memory } = createService();
    await expect(
      service.applySettingCommands(
        [
          { key: plainKey, value: 'Visoko Grad' },
          { key: secretKey, value: redactedSecretPlaceholder },
        ],
        { reason: 'batch iz klijenta', actorUserId: 'admin-1' },
      ),
    ).rejects.toMatchObject({ code: settingsErrorCodes.valueReserved });
    // All-or-nothing: the editable half is not written either.
    expect(memory.getStored(plainKey)).toBeUndefined();
  });

  it('reports replace, clear and unchanged in one batch', async () => {
    const { service, memory } = createService();
    await service.setSettingValue(secretKey, 'tajna-lozinka-1', reason);
    await service.setSettingValue(settingKeys.publicBrandingAppName, 'Stari naziv', reason);
    const result = await service.applySettingCommands(
      [
        { key: plainKey, value: 'Visoko Grad' },
        { key: secretKey, action: 'clear' },
        { key: settingKeys.publicBrandingAppName, action: 'unchanged' },
      ],
      { reason: 'jedan zahtjev', actorUserId: 'admin-1' },
    );
    expect(result.updatedKeys).toEqual([plainKey]);
    expect(result.clearedKeys).toEqual([secretKey]);
    expect(result.unchangedKeys).toEqual([settingKeys.publicBrandingAppName]);
    expect(memory.getStored(plainKey)).toBeDefined();
    expect(memory.getStored(secretKey)).toBeUndefined();
    expect(memory.getStored(settingKeys.publicBrandingAppName)?.value).toBe('Stari naziv');
  });

  it('answers the HTTP surface with 400 SETTING_VALUE_RESERVED, and 200 for a clear', async () => {
    const { controller, memory } = createService();
    const refused = await controller
      .updateSetting({ key: secretKey, value: redactedSecretPlaceholder, reason: 'echo' }, request)
      .catch((thrown: unknown) => thrown);
    expect(refused).toBeInstanceOf(BadRequestException);
    expect((refused as BadRequestException).getStatus()).toBe(400);
    expect((refused as BadRequestException).getResponse()).toMatchObject({
      code: settingsErrorCodes.valueReserved,
      details: { key: secretKey },
    });

    await controller.updateSetting({ key: secretKey, value: 'prava-lozinka', reason: 'postavljanje' }, request);
    const cleared = await controller.updateSetting(
      { key: secretKey, action: 'clear', reason: 'uklanjanje lozinke' },
      request,
    );
    expect(cleared.clearedKeys).toEqual([secretKey]);
    expect(cleared.updatedKeys).toEqual([]);
    expect(memory.getStored(secretKey)).toBeUndefined();
  });
});
