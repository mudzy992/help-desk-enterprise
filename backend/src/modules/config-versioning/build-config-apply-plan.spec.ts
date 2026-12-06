import { buildConfigApplyPlan } from './build-config-apply-plan';
import { createConfigSnapshotFixture } from './create-config-snapshot-fixture';
import type { ConfigSnapshot } from './config-versioning.types';
import type { SettingsRegistry } from '../settings/settings.types';

/*
 * W3.28 (`BA-config-versioning-05`): "what will this activation do" has to be
 * answerable before it happens, including the rows it will delete (routing is a
 * replace domain) and the rows it will skip (settings the registry does not know).
 */
function registryDouble(
  definitions: Record<string, { visibility: 'public' | 'private' | 'secret' }>,
): SettingsRegistry {
  const entries = Object.entries(definitions).map(([key, value]) => ({
    ...value,
    description: key,
    key,
  }));
  return {
    // W3.30: validation always runs now, so the double has to expose the same
    // shape the settings registry does (`definitions` is what validation iterates).
    definitions: entries,
    getDefinition: (key: string) => {
      const found = definitions[key];
      return found === undefined
        ? undefined
        : { ...found, description: key, key };
    },
  } as unknown as SettingsRegistry;
}

const enabled = {
  enabled: true,
  allowRollback: true,
  validationEnabled: true,
  blockActivationOnError: false,
  scopes: ['settings', 'routing', 'sla', 'service_catalog', 'service_forms', 'templates'],
};

function configurationOf(overrides: Record<string, unknown> = {}) {
  return { ...enabled, ...overrides } as never;
}

function recordOf(snapshot: ConfigSnapshot) {
  return {
    id: 'version-7',
    version: 7,
    status: 'VALIDATED' as const,
    snapshot,
  } as never;
}

describe('buildConfigApplyPlan', () => {
  it('counts the changes of every domain and keeps the apply contract next to them', async () => {
    const current = createConfigSnapshotFixture();
    const target = createConfigSnapshotFixture({
      settings: { ...current.settings, 'private.ticket.unroutedQueue.enabled': false },
      routing: { ...current.routing, rules: [] },
    });
    const registry = registryDouble(
      Object.fromEntries(
        Object.keys(target.settings).map((key) => [key, { visibility: 'private' as const }]),
      ),
    );

    const plan = await buildConfigApplyPlan({
      record: recordOf(target),
      current,
      registry,
      configuration: configurationOf(),
    });

    const routing = plan.domains.find((domain) => domain.domain === 'routing');
    const settings = plan.domains.find((domain) => domain.domain === 'settings');
    expect(routing?.mode).toBe('replace');
    // W3.71 (`BA-clog-07`): emptying `routing.rules` is one replacement of the list,
    // not a `remove` at `/routing/rules/0`. The plan counts diff entries — a list is
    // an entry like any other, and the domain mode (`replace`) already says that the
    // whole collection is what changes.
    expect(routing?.removed).toBe(0);
    expect(routing?.replaced).toBe(1);
    expect(settings?.replaced).toBe(1);
    // Totals are the sum of the domain counters, so they move with them: two
    // replacements (one list, one setting) and nothing removed by entry.
    expect(plan.totals.replaced).toBeGreaterThanOrEqual(2);
    expect(plan.totals.removed).toBe(0);
    expect(plan.notApplied).toEqual(['references']);
    expect(plan.parityPolicy).toContain('CONFIG_APPLY_PARITY_MISMATCH');
  });

  /*
   * W3.68 (`BA-config-versioning-16`): the retention executor writes an empty snapshot
   * over an expired version. Read as a plan, that empty estate is "delete everything",
   * which is the one instruction retention must never produce - so the plan refuses the
   * row by name before it reads it.
   */
  it('refuses a version whose snapshot was redacted by the retention policy', async () => {
    const current = createConfigSnapshotFixture();
    await expect(
      buildConfigApplyPlan({
        record: {
          id: 'version-7',
          version: 7,
          status: 'VALIDATED',
          snapshot: current,
          snapshotRedactedAt: new Date('2027-02-01T03:00:00.000Z'),
        } as never,
        current,
        registry: registryDouble({}),
        configuration: configurationOf(),
      }),
    ).rejects.toMatchObject({ code: 'CONFIG_SNAPSHOT_REDACTED' });
  });

  it('names the settings that will be skipped instead of applied', async () => {
    const current = createConfigSnapshotFixture();
    const target = createConfigSnapshotFixture({
      settings: {
        ...current.settings,
        'private.removed.in.this.build': true,
        'private.a.secret.looking.key': 'shh',
      },
    });
    const registry = registryDouble({
      ...Object.fromEntries(
        Object.keys(current.settings).map((key) => [key, { visibility: 'private' as const }]),
      ),
      'private.a.secret.looking.key': { visibility: 'secret' as const },
    });

    const plan = await buildConfigApplyPlan({
      record: recordOf(target),
      current,
      registry,
      configuration: configurationOf(),
    });

    const settings = plan.domains.find((domain) => domain.domain === 'settings');
    expect(settings?.skips).toEqual([
      { key: 'private.removed.in.this.build', reason: 'unknown-setting' },
      { key: 'private.a.secret.looking.key', reason: 'secret' },
    ]);
  });

  it('marks the domains outside the effective scope and leaves their counts at zero', async () => {
    const current = createConfigSnapshotFixture();
    const target = createConfigSnapshotFixture({
      scopes: ['settings'],
      routing: { ...current.routing, rules: [] },
    });
    const registry = registryDouble(
      Object.fromEntries(
        Object.keys(target.settings).map((key) => [key, { visibility: 'private' as const }]),
      ),
    );

    const plan = await buildConfigApplyPlan({
      record: recordOf(target),
      current,
      registry,
      configuration: configurationOf(),
      scopes: ['settings'],
    });

    const routing = plan.domains.find((domain) => domain.domain === 'routing');
    expect(routing?.inScope).toBe(false);
    expect(routing?.removed).toBe(0);
    expect(plan.scopes).toEqual(['settings']);
    expect(plan.domains.filter((domain) => domain.inScope).map((domain) => domain.domain)).toEqual([
      'settings',
    ]);
  });

  it('says whether activation would be blocked by validation', async () => {
    const current = createConfigSnapshotFixture();
    // A snapshot whose routing rule points at a service that does not exist is a
    // validation issue; with `blockActivationOnError` the plan says so up front.
    const target = createConfigSnapshotFixture({
      routing: {
        ...current.routing,
        rules: [
          { id: 'rule-9', originUnitId: 'ou-root', serviceId: 'service-missing', groupId: 'group-it' },
        ],
      },
    });
    const registry = registryDouble(
      Object.fromEntries(
        Object.keys(target.settings).map((key) => [key, { visibility: 'private' as const }]),
      ),
    );

    const plan = await buildConfigApplyPlan({
      record: recordOf(target),
      current,
      registry,
      configuration: { ...(enabled as object), blockActivationOnError: true } as never,
    });

    expect(plan.validationIssueCount).toBeGreaterThan(0);
    expect(plan.activationReady).toBe(false);
  });

  it('never calls a version with validation issues ready, even when the hatch is open (W3.30)', async () => {
    const current = createConfigSnapshotFixture();
    const target = createConfigSnapshotFixture({
      routing: {
        configuration: {
          unroutedQueueEnabled: false,
          unroutedQueueOwnerRole: 'SUPER_ADMIN',
          requireCoverage: true,
        },
        rules: [],
      },
    });
    const registry = registryDouble(
      Object.fromEntries(
        Object.keys(target.settings).map((key) => [key, { visibility: 'private' as const }]),
      ),
    );

    const plan = await buildConfigApplyPlan({
      record: recordOf(target),
      current,
      registry,
      // `blockActivationOnError = false` used to make this plan green.
      configuration: configurationOf({ blockActivationOnError: false }),
    });

    expect(plan.validationIssueCount).toBeGreaterThan(0);
    expect(plan.activationReady).toBe(false);
    expect(plan.activationRequiresBreakGlass).toBe(true);
  });
});
