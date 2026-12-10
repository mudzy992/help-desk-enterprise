import { randomBytes } from 'node:crypto';
import { runWithRequestId } from '../../common/request-context/request-context.storage';
import { createInMemorySettingsPrisma } from './create-in-memory-settings-prisma';
import { applicationSettings } from './definitions/application-settings';
import { createSettingsRegistry } from './registry/create-settings-registry';
import { settingKeys } from './setting-keys';
import {
  newSettingsCorrelationId,
  resolveSettingsRequestId,
} from './settings-mutation-correlation';
import { settingsErrorCodes } from './settings.error';
import type { SettingsRealtimeHub } from './settings-realtime.hub';
import type { SettingsUpdatedRealtimePayload } from './settings-realtime.types';
import { SettingsService } from './settings.service';
import type { SettingsRegistry } from './settings.types';

jest.mock('../../common/prisma/prisma.service', () => ({
  PrismaService: class PrismaService {},
}));

// A secret row is ciphertext on the way in; the double needs the key the container
// has. Generated per run — these tests are about the correlation id, not a value.
process.env.SETTINGS_ENCRYPTION_KEY =
  process.env.SETTINGS_ENCRYPTION_KEY ?? randomBytes(32).toString('base64');

/**
 * W3.57 (`BA-settings-07`): one settings operation has **one** correlation id, and
 * the API response, every change-log row it writes (including `clear` and the
 * dependent resets) and every realtime event it emits all name that id.
 *
 * Before this, an HTTP save only had an id by accident (the ambient request
 * store), and a CLI, install or checklist write had none at all — so a
 * configuration change could not be joined to the request, the gateway/WAF
 * trace or the incident timeline, and a ten-key pack looked like ten unrelated
 * changes.
 */
describe('settings request correlation (W3.57, BA-settings-07)', () => {
  const registry: SettingsRegistry = createSettingsRegistry(applicationSettings);
  const secretKey = settingKeys.privateSmtpPassword;
  const plainKey = settingKeys.publicBrandingOrganizationName;
  const otherPlainKey = settingKeys.publicBrandingSupportEmail;

  type RecordingHub = Pick<SettingsRealtimeHub, 'publish'> & {
    readonly published: SettingsUpdatedRealtimePayload[];
  };

  const createService = () => {
    const memory = createInMemorySettingsPrisma();
    const published: SettingsUpdatedRealtimePayload[] = [];
    const hub: RecordingHub = {
      published,
      publish: (payload: SettingsUpdatedRealtimePayload) => {
        published.push(payload);
      },
    };
    const service = new SettingsService(
      registry,
      memory.prisma as never,
      hub as unknown as SettingsRealtimeHub,
    );
    return { service, memory, published };
  };

  const reason = { reason: 'izmjena konfiguracije', actorUserId: 'admin-1' };
  const allowedRequestId = /^settings-(request|install|cli|system):[0-9a-f-]{36}$/u;

  it('uses the ambient request id for the response, the log row and the realtime event', async () => {
    const { service, memory, published } = createService();
    const result = await runWithRequestId('req-7f3a91', () =>
      service.setSettingValue(secretKey, 'tajna-lozinka-1', reason),
    );

    expect(result.requestId).toBe('req-7f3a91');
    const rows = memory.changeLogs.filter((row) => row.entityId === secretKey);
    expect(rows).toHaveLength(1);
    expect(rows[0]?.requestId).toBe('req-7f3a91');
    // The secret is not broadcast (it is not a public key), but the write must
    // not emit an event with a *different* id either.
    for (const event of published) {
      expect(event.requestId).toBe('req-7f3a91');
    }
  });

  it('carries the id into the realtime payload of a broadcast key', async () => {
    const { service, published } = createService();
    await runWithRequestId('req-broadcast', () =>
      service.setSettingValue(plainKey, 'Visoko Grad', reason),
    );
    const event = published.find((entry) => entry.key === plainKey);
    expect(event).toMatchObject({ requestId: 'req-broadcast' });
  });

  it('lets an explicit id win over the ambient one, for a caller that knows its own', async () => {
    const { service, memory } = createService();
    const result = await runWithRequestId('req-ambient', () =>
      service.setSettingValue(plainKey, 'Visoko Grad', {
        ...reason,
        requestId: 'req-explicit',
      }),
    );
    expect(result.requestId).toBe('req-explicit');
    expect(memory.changeLogs.at(-1)?.requestId).toBe('req-explicit');
  });

  it('gives every key of one batch the same id', async () => {
    const { service, memory } = createService();
    const result = await runWithRequestId('req-batch', () =>
      service.setSettingValues(
        [
          { key: plainKey, value: 'Visoko Grad' },
          { key: otherPlainKey, value: 'podrska@visokograd.example' },
        ],
        reason,
      ),
    );
    expect(result.requestId).toBe('req-batch');
    expect(result.updatedKeys).toHaveLength(2);
    const ids = memory.changeLogs.map((row) => row.requestId);
    expect(ids).toEqual(['req-batch', 'req-batch']);
  });

  it('gives a `clear` the same id as the write it replaced', async () => {
    const { service, memory } = createService();
    await service.setSettingValue(secretKey, 'tajna-lozinka-1', reason);
    const result = await runWithRequestId('req-clear', () =>
      service.applySettingCommands([{ key: secretKey, action: 'clear' }], reason),
    );
    expect(result.requestId).toBe('req-clear');
    expect(result.clearedKeys).toEqual([secretKey]);
    const deletion = memory.changeLogs.at(-1);
    expect(deletion).toMatchObject({
      entityId: secretKey,
      requestId: 'req-clear',
    });
    expect(deletion?.diff.action).toBe('delete');
  });

  it('answers a no-op `unchanged` echo with the request id and writes nothing', async () => {
    const { service, memory } = createService();
    const result = await runWithRequestId('req-echo', () =>
      service.applySettingCommands(
        [{ key: secretKey, action: 'unchanged' }],
        reason,
      ),
    );
    expect(result).toMatchObject({ requestId: 'req-echo', unchangedKeys: [secretKey] });
    expect(memory.changeLogs).toHaveLength(0);
  });

  it('mints an id when there is no request at all — never `null`', async () => {
    const { service, memory } = createService();
    const result = await service.setSettingValue(plainKey, 'Visoko Grad', reason);
    expect(result.requestId).toMatch(allowedRequestId);
    expect(memory.changeLogs.at(-1)?.requestId).toBe(result.requestId);

    const second = await service.setSettingValue(otherPlainKey, 'podrska@visokograd.example', reason);
    // Two operations are two traces: minting must not collapse them.
    expect(second.requestId).not.toBe(result.requestId);
  });

  it('accepts an id a CLI run minted for itself and keeps it across the pack', () => {
    const cliId = newSettingsCorrelationId('cli');
    expect(cliId).toMatch(allowedRequestId);
    expect(resolveSettingsRequestId({ requestId: cliId, kind: 'cli' })).toBe(cliId);
    // Same operation, same id — the caller passes it once and reuses it.
    expect(resolveSettingsRequestId({ requestId: cliId, kind: 'cli' })).toBe(cliId);
  });

  it('prefers the ambient id over minting, and the requested kind over the default', async () => {
    const ambient = await runWithRequestId('req-9c1', async () =>
      resolveSettingsRequestId({ kind: 'install' }),
    );
    expect(ambient).toBe('req-9c1');
    expect(resolveSettingsRequestId({ kind: 'install' })).toMatch(/^settings-install:/u);
    expect(resolveSettingsRequestId({ kind: 'system' })).toMatch(/^settings-system:/u);
  });

  it('refuses an explicit id the shared policy cannot accept, and writes nothing', async () => {
    const { service, memory } = createService();
    await expect(
      service.setSettingValue(plainKey, 'Visoko Grad', {
        ...reason,
        requestId: 'not a valid id\nwith a newline',
      }),
    ).rejects.toMatchObject({ code: settingsErrorCodes.requestIdInvalid });
    expect(memory.getStored(plainKey)).toBeUndefined();
    expect(memory.changeLogs).toHaveLength(0);
  });

  it('refuses an over-long id instead of truncating it into a different one', async () => {
    const { service } = createService();
    await expect(
      service.setSettingValue(plainKey, 'Visoko Grad', {
        ...reason,
        requestId: 'a'.repeat(129),
      }),
    ).rejects.toMatchObject({ code: settingsErrorCodes.requestIdInvalid });
  });

  it('gives a dependent reset the id of the write that caused it', async () => {
    const { service, memory } = createService();
    const parentKey = settingKeys.privateReadOnlyModeEnabled;
    await runWithRequestId('req-reset', () =>
      service.setSettingValue(parentKey, true, { ...reason, requestId: 'req-reset' }),
    );
    const entry = memory.changeLogs.find((row) => row.entityId === parentKey);
    expect(entry?.requestId).toBe('req-reset');
    // Whatever the reset wrote lives inside this entry: one operation, one id.
    expect(entry?.diff).toMatchObject({ resourceId: parentKey });
  });
});
