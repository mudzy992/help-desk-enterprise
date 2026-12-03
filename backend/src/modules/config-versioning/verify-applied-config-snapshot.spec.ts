import { computeCatalogStateHash } from './catalog-state-hash';
import { createConfigSnapshotFixture } from './create-config-snapshot-fixture';
import type { ConfigSnapshot } from './config-versioning.types';
import type { SettingsRegistry } from '../settings/settings.types';
import { verifyAppliedConfigSnapshot } from './verify-applied-config-snapshot';

/*
 * W3.28 (`BA-config-versioning-05`): ACTIVE must mean "the database holds what the
 * snapshot says". The verifier reads back through the *same transaction* and
 * refuses the promotion when anything differs. These tests are the refusal: a
 * value that did not land, a routing rule that survived a replace, a catalog that
 * moved, a template that came back inactive.
 */
function registryDouble(overrides: Record<string, 'secret'> = {}): SettingsRegistry {
  return {
    getDefinition: (key: string) => ({
      key,
      description: key,
      visibility: overrides[key] ?? 'private',
    }),
  } as unknown as SettingsRegistry;
}

function transactionDouble(snapshot: ConfigSnapshot, overrides: Record<string, unknown[]> = {}) {
  const settingsRows = Object.entries(snapshot.settings).map(([key, value]) => ({
    key,
    value,
    scope: 'PRIVATE',
    isSecret: false,
  }));
  const rows: Record<string, unknown[]> = {
    appSetting: settingsRows,
    routingRule: snapshot.routing.rules.map((rule) => ({ ...rule })),
    businessHoursCalendar: snapshot.sla.calendars.map((calendar) => ({
      ...calendar,
      holidays: calendar.holidays.map((holiday) => ({ date: new Date(`${holiday.date}T00:00:00.000Z`), name: holiday.name })),
    })),
    slaProfile: snapshot.sla.profiles.map((profile) => ({ ...profile })),
    slaRule: snapshot.sla.rules.map((rule) => ({ ...rule })),
    slaEscalationRule: snapshot.sla.escalations.map((rule) => ({ ...rule })),
    priorityMatrixRule: snapshot.sla.priorityMatrix.map((rule) => ({ ...rule })),
    responseTemplate: (snapshot.templates?.responseTemplates ?? []).map((template) => ({
      id: template.id,
      isActive: template.isActive,
    })),
    playbook: (snapshot.templates?.playbooks ?? []).map((playbook) => ({
      id: playbook.id,
      isActive: playbook.isActive,
    })),
    ...overrides,
  };
  const delegate = (name: string) => ({
    findMany: jest.fn(async (args?: { where?: { key?: { in?: string[] }; id?: { in?: string[] } } }) => {
      const all = (rows[name] ?? []) as Record<string, unknown>[];
      const keys = args?.where?.key?.in;
      if (keys !== undefined) return all.filter((row) => keys.includes(String(row.key)));
      const ids = args?.where?.id?.in;
      if (ids !== undefined) return all.filter((row) => ids.includes(String(row.id)));
      return all;
    }),
  });
  return {
    appSetting: delegate('appSetting'),
    routingRule: delegate('routingRule'),
    businessHoursCalendar: delegate('businessHoursCalendar'),
    slaProfile: delegate('slaProfile'),
    slaRule: delegate('slaRule'),
    slaEscalationRule: delegate('slaEscalationRule'),
    priorityMatrixRule: delegate('priorityMatrixRule'),
    service: delegate('service'),
    formVersion: delegate('formVersion'),
    responseTemplate: delegate('responseTemplate'),
    playbook: delegate('playbook'),
  };
}

const fixture = createConfigSnapshotFixture();

describe('verifyAppliedConfigSnapshot', () => {
  it('passes when the transaction holds exactly what the snapshot says', async () => {
    const withHash: ConfigSnapshot = {
      ...fixture,
      catalogStateHash: computeCatalogStateHash(fixture.catalog.services, fixture.forms.versions),
    };
    const transaction = transactionDouble(withHash, {
      service: fixture.catalog.services as unknown as unknown[],
      formVersion: fixture.forms.versions as unknown as unknown[],
    });

    await expect(
      verifyAppliedConfigSnapshot(transaction as never, {
        snapshot: withHash,
        registry: registryDouble(),
      }),
    ).resolves.toBeUndefined();
  });

  it('refuses an activation whose setting did not land', async () => {
    const snapshot = fixture;
    const transaction = transactionDouble(snapshot, {
      appSetting: Object.entries(snapshot.settings).map(([key, value]) => ({
        key,
        // The write was lost for one key - the classic "apply returned, nothing
        // changed" case ACTIVE used to hide.
        value: key === 'private.ticket.unroutedQueue.enabled' ? !value : value,
        scope: 'PRIVATE',
        isSecret: false,
      })),
    });

    const failure = await verifyAppliedConfigSnapshot(transaction as never, {
      snapshot,
      registry: registryDouble(),
    }).catch((error: unknown) => error);

    expect(failure).toMatchObject({ code: 'CONFIG_APPLY_PARITY_MISMATCH' });
    expect(failure).toMatchObject({
      details: [
        expect.objectContaining({
          path: 'settings.private.ticket.unroutedQueue.enabled',
          code: 'PARITY_SETTINGS',
        }),
      ],
    });
  });

  it('refuses a routing rule that survived a replace-mode apply', async () => {
    const snapshot: ConfigSnapshot = { ...fixture, routing: { ...fixture.routing, rules: [] } };
    const transaction = transactionDouble(snapshot, {
      routingRule: [{ id: 'rule-stale', originUnitId: 'ou-root', serviceId: 'service-vpn', groupId: 'group-it' }],
    });

    const failure = await verifyAppliedConfigSnapshot(transaction as never, {
      snapshot,
      registry: registryDouble(),
    }).catch((error: unknown) => error);

    expect(failure).toMatchObject({ code: 'CONFIG_APPLY_PARITY_MISMATCH' });
    expect(failure).toMatchObject({
      details: [expect.objectContaining({ path: 'routing.routing.rules.rule-stale' })],
    });
  });

  it('refuses a catalog that no longer matches its state hash', async () => {
    const snapshot: ConfigSnapshot = {
      ...fixture,
      catalogStateHash: computeCatalogStateHash(fixture.catalog.services, fixture.forms.versions),
    };
    const transaction = transactionDouble(snapshot, {
      service: [{ ...fixture.catalog.services[0], name: 'VPN (renamed)' }],
      formVersion: fixture.forms.versions as unknown as unknown[],
    });

    const failure = await verifyAppliedConfigSnapshot(transaction as never, {
      snapshot,
      registry: registryDouble(),
    }).catch((error: unknown) => error);

    expect(failure).toMatchObject({ code: 'CONFIG_APPLY_PARITY_MISMATCH' });
    expect(failure).toMatchObject({
      details: [expect.objectContaining({ path: 'catalog.catalog.stateHash' })],
    });
  });

  it('tolerates a live SLA profile the snapshot does not name', async () => {
    // Profiles are upserted and never deleted (unlike rules and escalations), so an
    // extra live row is not a parity failure - refusing it would block a correct
    // activation, which is the failure mode this check must not introduce.
    const snapshot = fixture;
    const transaction = transactionDouble(snapshot, {
      slaProfile: [
        ...snapshot.sla.profiles,
        {
          id: 'profile-extra',
          key: 'PROBLEM',
          name: 'Problem',
          description: null,
          calendarId: 'cal-1',
          isActive: true,
        },
      ],
      service: fixture.catalog.services as unknown as unknown[],
      formVersion: fixture.forms.versions as unknown as unknown[],
    });

    await expect(
      verifyAppliedConfigSnapshot(transaction as never, {
        snapshot,
        registry: registryDouble(),
      }),
    ).resolves.toBeUndefined();
  });

  it('only verifies the domains the apply touched', async () => {
    // Routing is out of scope, so a live rule the snapshot does not name is not a
    // parity failure: the activation never claimed to manage routing.
    const snapshot: ConfigSnapshot = { ...fixture, routing: { ...fixture.routing, rules: [] } };
    const transaction = transactionDouble(snapshot, {
      routingRule: [{ id: 'rule-stale', originUnitId: 'ou-root', serviceId: 'service-vpn', groupId: 'group-it' }],
    });

    await expect(
      verifyAppliedConfigSnapshot(transaction as never, {
        snapshot,
        registry: registryDouble(),
        domains: ['settings', 'sla'],
      }),
    ).resolves.toBeUndefined();
  });

  it('ignores the settings the apply is documented to skip', async () => {
    const snapshot: ConfigSnapshot = {
      ...fixture,
      settings: { ...fixture.settings, 'private.secret.only': 'never-stored' },
    };
    const transaction = transactionDouble({ ...snapshot, settings: fixture.settings });

    await expect(
      verifyAppliedConfigSnapshot(transaction as never, {
        snapshot,
        registry: registryDouble({ 'private.secret.only': 'secret' }),
      }),
    ).resolves.toBeUndefined();
  });
});
