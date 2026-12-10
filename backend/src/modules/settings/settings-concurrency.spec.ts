import {
  AUTHENTICATED_PRINCIPAL_REQUEST_KEY,
  type AuthenticatedHttpRequest,
} from '../authentication/authenticated-request';
import { createInMemorySettingsPrisma } from './create-in-memory-settings-prisma';
import { applicationSettings } from './definitions/application-settings';
import { createSettingsRegistry } from './registry/create-settings-registry';
import { settingKeys } from './setting-keys';
import { SettingsController } from './settings.controller';
import { formatSettingsEtag, readSettingsIfMatch, resolveExpectedRevision } from './settings-etag';
import { settingsErrorCodes } from './settings.error';
import type { SettingsRealtimeHub } from './settings-realtime.hub';
import type { SettingsUpdatedRealtimePayload } from './settings-realtime.types';
import { SettingsService } from './settings.service';
import type { SettingsRegistry } from './settings.types';

jest.mock('../../common/prisma/prisma.service', () => ({
  PrismaService: class PrismaService {},
}));

/**
 * W3.59 (`BA-settings-09`): the registry read said nothing about *which* version it
 * described, `PUT` accepted no precondition, and the confirmation modal listed a
 * reset plan the server never checked again. Two administrators (or a preview→save
 * window) could therefore silently lose the newer decision.
 *
 * These tests are the two acceptance criteria of the finding:
 *
 * 1. a write whose ETag is stale **fails, and changes nothing** — no value, no
 *    change-log row, no realtime event;
 * 2. a stale preview **never executes a different reset plan**.
 */
describe('settings concurrency and previews (W3.59, BA-settings-09)', () => {
  const registry: SettingsRegistry = createSettingsRegistry(applicationSettings);
  const plainKey = settingKeys.publicBrandingOrganizationName;
  const parentKey = settingKeys.privateEdgeExtensionEnabled;
  const asRequest = (subjectId: string) =>
    ({
      [AUTHENTICATED_PRINCIPAL_REQUEST_KEY]: {
        subjectId,
        permissions: [],
        roles: [],
      },
    }) as unknown as AuthenticatedHttpRequest;
  const request = asRequest('admin-1');
  const reason = { reason: 'izmjena konfiguracije', actorUserId: 'admin-1' };

  const createHarness = () => {
    const memory = createInMemorySettingsPrisma();
    const published: SettingsUpdatedRealtimePayload[] = [];
    const hub = {
      publish: (payload: SettingsUpdatedRealtimePayload) => published.push(payload),
    } as unknown as SettingsRealtimeHub;
    const service = new SettingsService(registry, memory.prisma as never, hub);
    return { service, memory, published, controller: new SettingsController(service) };
  };

  const fakeResponse = () => {
    const headers = new Map<string, string>();
    return {
      headers,
      setHeader(name: string, value: string) {
        headers.set(name.toLowerCase(), value);
      },
    };
  };

  /** The controller throws Nest exceptions; the stable code lives in the body. */
  const readHttpError = async (promise: Promise<unknown>) => {
    const thrown = (await promise.then(
      () => null,
      (error: unknown) => error,
    )) as { getResponse?: () => unknown } | null;
    expect(thrown).not.toBeNull();
    return (thrown?.getResponse?.() ?? thrown) as Record<string, unknown>;
  };

  describe('ETag and If-Match', () => {
    it('publishes the revision with the registry read', async () => {
      const { controller } = createHarness();
      const response = fakeResponse();
      await controller.listSettingsRegistry(response);
      expect(response.headers.get('etag')).toBe(formatSettingsEtag(1n));
      // The body describes one version; a proxy must not pair it with another.
      expect(response.headers.get('cache-control')).toBe('no-store');
    });

    it('answers the same revision for callers that cannot read headers', async () => {
      const { controller } = createHarness();
      await expect(controller.readSettingsRevisionState()).resolves.toEqual({
        revision: 1,
        etag: 'W/"settings-1"',
      });
    });

    it('accepts a write that carries the current revision, and moves it', async () => {
      const { controller } = createHarness();
      const response = await controller.updateSetting(
        { key: plainKey, value: 'Visoko Grad', reason: 'ime', expectedRevision: 1 },
        request,
      );
      expect(response.updatedKeys).toEqual([plainKey]);
      expect(response.revision).toBe(2);
    });

    it('refuses a stale ETag and changes nothing at all', async () => {
      const { controller, memory, published } = createHarness();
      // Administrator A saves first.
      await controller.updateSetting(
        { key: plainKey, value: 'Visoko Grad', reason: 'prvi', expectedRevision: 1 },
        request,
      );
      const storedAfterFirst = memory.getStored(plainKey)?.value;
      const logsAfterFirst = memory.changeLogs.length;
      const publishedAfterFirst = published.length;

      // Administrator B still holds revision 1 and would overwrite A's decision.
      const error = await readHttpError(
        controller.updateSetting(
          { key: plainKey, value: 'Drugo ime', reason: 'drugi', expectedRevision: 1 },
          request,
        ),
      );

      expect(error).toMatchObject({ code: settingsErrorCodes.configStale });
      expect(memory.getStored(plainKey)?.value).toBe(storedAfterFirst);
      expect(memory.changeLogs).toHaveLength(logsAfterFirst);
      expect(published).toHaveLength(publishedAfterFirst);
    });

    it('reads `If-Match` the way a client sends it, and `*` as "no condition"', () => {
      expect(readSettingsIfMatch('W/"settings-42"')).toBe(42n);
      expect(readSettingsIfMatch('"settings-42"')).toBe(42n);
      expect(readSettingsIfMatch('"42"')).toBe(42n);
      expect(readSettingsIfMatch('*')).toBeNull();
      expect(readSettingsIfMatch('   ')).toBeNull();
      expect(() => readSettingsIfMatch('W/"settings-abc"')).toThrow(
        expect.objectContaining({ code: settingsErrorCodes.preconditionInvalid }),
      );
    });

    it('lets the header win, and refuses a header/body disagreement', () => {
      expect(
        resolveExpectedRevision({ ifMatch: 'W/"settings-7"', bodyExpectedRevision: undefined }),
      ).toBe(7n);
      expect(resolveExpectedRevision({ ifMatch: undefined, bodyExpectedRevision: 5 })).toBe(5n);
      expect(
        resolveExpectedRevision({ ifMatch: 'W/"settings-7"', bodyExpectedRevision: 7 }),
      ).toBe(7n);
      expect(() =>
        resolveExpectedRevision({ ifMatch: 'W/"settings-7"', bodyExpectedRevision: 6 }),
      ).toThrow(expect.objectContaining({ code: settingsErrorCodes.preconditionInvalid }));
    });

    it('applies a write sent with the current If-Match through the controller', async () => {
      const { controller } = createHarness();
      const response = await controller.updateSettingsBatch(
        {
          entries: [{ key: plainKey, value: 'Visoko Grad' }],
          reason: 'batch',
          expectedRevision: 1,
        },
        request,
        'W/"settings-1"',
      );
      expect(response.updatedKeys).toEqual([plainKey]);
    });
  });

  describe('preview token', () => {
    it('binds the plan, the revision and the actor, and applies exactly it', async () => {
      const { controller, memory } = createHarness();
      const preview = await controller.listSettingDependents({ key: parentKey }, request);
      expect(preview.items.length).toBeGreaterThan(0);
      expect(preview.revision).toBe(1);
      expect(typeof preview.token).toBe('string');

      const response = await controller.updateSetting(
        {
          key: parentKey,
          value: false,
          reason: 'isključi modul',
          resetDependents: true,
          previewToken: preview.token,
          expectedRevision: preview.revision,
        },
        request,
      );
      expect(response.resetDependents).toEqual(preview.items);
      // And the log says the same thing the modal said.
      const parent = memory.changeLogs.find((entry) => entry.entityId === parentKey)!;
      expect(parent.diff.after).toMatchObject({
        resetDependents: preview.items.map((item) => ({ key: item.key, action: item.action })),
      });
    });

    it('refuses a preview whose revision moved, and executes no reset plan', async () => {
      const { controller, memory, published } = createHarness();
      const preview = await controller.listSettingDependents({ key: parentKey }, request);

      // Somebody else saves in between — the plan may or may not have changed, but
      // the confirmation was made against a configuration that no longer exists.
      await controller.updateSetting(
        { key: plainKey, value: 'Visoko Grad', reason: 'neko drugi' },
        request,
      );
      const logsBefore = memory.changeLogs.length;
      const publishedBefore = published.length;

      const error = await readHttpError(
        controller.updateSetting(
          {
            key: parentKey,
            value: false,
            reason: 'isključi modul',
            resetDependents: true,
            previewToken: preview.token,
          },
          request,
        ),
      );

      expect(error).toMatchObject({
        code: settingsErrorCodes.previewStale,
        details: { reason: 'revision_changed', retryable: true },
      });
      // Nothing was written, nothing was reset, nothing was announced.
      expect(memory.changeLogs).toHaveLength(logsBefore);
      expect(published).toHaveLength(publishedBefore);
      expect(memory.getStored(parentKey)).toBeUndefined();
    });

    it('refuses a token whose plan is not the plan that would run', async () => {
      const { controller, memory } = createHarness();
      const preview = await controller.listSettingDependents({ key: parentKey }, request);
      // Forge a plan: same revision, same key, different dependents. The server
      // recomputes the plan and refuses — a token is never trusted as evidence.
      const forged = Buffer.from(
        JSON.stringify({
          v: 1,
          k: parentKey,
          a: 'admin-1',
          r: '1',
          h: 'bm90LXRoZS1yZWFsLXBsYW4',
        }),
      ).toString('base64url');
      expect(
        await readHttpError(
          controller.updateSetting(
            {
              key: parentKey,
              value: false,
              reason: 'isključi modul',
              resetDependents: true,
              previewToken: forged,
            },
            request,
          ),
        ),
      ).toMatchObject({
        code: settingsErrorCodes.previewStale,
        details: { reason: 'plan_changed' },
      });
      expect(memory.changeLogs).toHaveLength(0);

      // The real token still works, so the refusal was about the plan, not the key.
      await expect(
        controller.updateSetting(
          {
            key: parentKey,
            value: false,
            reason: 'isključi modul',
            resetDependents: true,
            previewToken: preview.token,
          },
          request,
        ),
      ).resolves.toMatchObject({ updatedKeys: [parentKey] });
    });

    it('refuses a token confirmed by another administrator', async () => {
      const { controller, memory } = createHarness();
      const preview = await controller.listSettingDependents({ key: parentKey }, request);
      const otherAdmin = asRequest('admin-2');
      expect(
        await readHttpError(
          controller.updateSetting(
            {
              key: parentKey,
              value: false,
              reason: 'isključi modul',
              resetDependents: true,
              previewToken: preview.token,
            },
            otherAdmin,
          ),
        ),
      ).toMatchObject({
        code: settingsErrorCodes.previewInvalid,
        details: { reason: 'actor_mismatch' },
      });
      expect(memory.changeLogs).toHaveLength(0);
    });

    it('refuses a token without the reset confirmation it stands for', async () => {
      const { controller } = createHarness();
      const preview = await controller.listSettingDependents({ key: parentKey }, request);
      expect(
        await readHttpError(
          controller.updateSetting(
            {
              key: parentKey,
              value: false,
              reason: 'isključi modul',
              previewToken: preview.token,
            },
            request,
          ),
        ),
      ).toMatchObject({
        code: settingsErrorCodes.previewInvalid,
        details: { reason: 'reset_not_confirmed' },
      });
    });

    it('refuses a token that belongs to a key the request does not write', async () => {
      const { controller } = createHarness();
      const preview = await controller.listSettingDependents({ key: parentKey }, request);
      expect(
        await readHttpError(
          controller.updateSetting(
            {
              key: plainKey,
              value: 'Visoko Grad',
              reason: 'drugo',
              resetDependents: true,
              previewToken: preview.token,
            },
            request,
          ),
        ),
      ).toMatchObject({
        code: settingsErrorCodes.previewInvalid,
        details: { reason: 'key_mismatch' },
      });
    });

    it('refuses a malformed token as a bad request, not as a stale preview', async () => {
      const { controller } = createHarness();
      for (const token of ['not-a-token!', Buffer.from('{}').toString('base64url')]) {
        expect(
          await readHttpError(
            controller.updateSetting(
              {
                key: parentKey,
                value: false,
                reason: 'isključi modul',
                resetDependents: true,
                previewToken: token,
              },
              request,
            ),
          ),
        ).toMatchObject({ code: settingsErrorCodes.previewInvalid });
      }
    });

    it('keeps the old preview endpoint usable for a caller that only shows a list', async () => {
      const { service } = createHarness();
      const items = await service.previewDependentResets(parentKey);
      expect(items.length).toBeGreaterThan(0);
      expect(items.every((item) => item.causedBy === parentKey)).toBe(true);
    });
  });
});
