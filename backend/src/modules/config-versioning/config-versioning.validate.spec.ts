import { createSettingsRegistry } from '../settings/registry/create-settings-registry';
import { buildRollbackSnapshot } from './build-rollback-snapshot';
import { configVersioningScopes } from './config-versioning.constants';
import { configVersioningErrorCodes } from './config-versioning.constants';
import { ConfigVersioningError } from './config-versioning.error';
import { createConfigSnapshotFixture } from './create-config-snapshot-fixture';
import { diffConfigSnapshots } from './diff-config-snapshots';
import { assertConfigActivationAllowed } from './config-versioning-access';
import { validateConfigSnapshot } from './validate-config-snapshot';
import type { ConfigVersioningConfiguration } from './config-versioning.types';

const registry = createSettingsRegistry([]);

const configuration = (
  scopes: readonly string[],
): ConfigVersioningConfiguration => ({
  enabled: true,
  allowRollback: true,
  validationEnabled: true,
  blockActivationOnError: true,
  shadowModeEnabled: true,
  shadowRequireAcceptedRun: false,
  shadowMaxMismatchRatio: 0.1,
  shadowMinCoverageRatio: 0,
  scopes,
});

describe('validateConfigSnapshot', () => {
  it('returns routing coverage errors that block activation', () => {
    const snapshot = createConfigSnapshotFixture({
      routing: {
        configuration: {
          unroutedQueueEnabled: false,
          unroutedQueueOwnerRole: 'SUPER_ADMIN',
          requireCoverage: true,
        },
        rules: [],
      },
    });
    const errors = validateConfigSnapshot(
      snapshot,
      registry,
      configuration([configVersioningScopes.routing]),
    );
    expect(errors.some((issue) => issue.code === 'ROUTING_UNCOVERED')).toBe(
      true,
    );
    expect(() =>
      assertConfigActivationAllowed(
        snapshot,
        registry,
        configuration([configVersioningScopes.routing]),
      ),
    ).toThrow(ConfigVersioningError);
    try {
      assertConfigActivationAllowed(
        snapshot,
        registry,
        configuration([configVersioningScopes.routing]),
      );
    } catch (error) {
      expect(error).toMatchObject({
        code: configVersioningErrorCodes.validationFailed,
      });
      expect(
        (error as ConfigVersioningError).details?.some(
          (issue) => issue.code === 'ROUTING_UNCOVERED',
        ),
      ).toBe(true);
    }
  });

  it('flags incomplete SLA priority coverage', () => {
    const base = createConfigSnapshotFixture();
    const snapshot = createConfigSnapshotFixture({
      sla: {
        ...base.sla,
        rules: base.sla.rules.filter((rule) => rule.priority !== 'CRITICAL'),
      },
    });
    const errors = validateConfigSnapshot(
      snapshot,
      registry,
      configuration([configVersioningScopes.sla]),
    );
    expect(
      errors.some((issue) => issue.code === 'SLA_PRIORITY_INCOMPLETE'),
    ).toBe(true);
  });
});

describe('mandatory catalog validation', () => {
  it('blocks routing coverage failures even when configurable validation is disabled (W3.30)', () => {
    const snapshot = createConfigSnapshotFixture({
      routing: {
        configuration: {
          unroutedQueueEnabled: false,
          unroutedQueueOwnerRole: 'SUPER_ADMIN',
          requireCoverage: true,
        },
        rules: [],
      },
    });
    // W3.30: `validationEnabled = false` no longer skips the domain rules - the
    // switch cannot turn the gate off, it only describes the automatic pre-check.
    const permissive = {
      ...configuration([configVersioningScopes.routing]),
      validationEnabled: false,
      blockActivationOnError: false,
    };

    expect(validateConfigSnapshot(snapshot, registry, permissive)).toContainEqual(
      expect.objectContaining({ code: 'ROUTING_UNCOVERED' }),
    );
    // Even with the escape hatch open and an acknowledged, SUPER_ADMIN caller, the
    // *default* answer is still a refusal: a coverage issue is waivable only through
    // the explicit break-glass path, never silently.
    expect(() =>
      assertConfigActivationAllowed(snapshot, registry, permissive),
    ).toThrow(ConfigVersioningError);
    expect(() =>
      assertConfigActivationAllowed(snapshot, registry, permissive, undefined, {
        acknowledgeValidationErrors: true,
        actorIsSuperAdmin: true,
      }),
    ).not.toThrow();
  });

  it('blocks invalid form lifecycle state even when configurable validation is disabled', () => {
    const base = createConfigSnapshotFixture();
    const activeForm = base.forms.versions[0]!;
    const snapshot = createConfigSnapshotFixture({
      forms: {
        versions: [
          activeForm,
          { ...activeForm, id: 'form-vpn-2', version: 2 },
        ],
      },
    });
    const permissive = {
      ...configuration([configVersioningScopes.serviceForms]),
      validationEnabled: false,
      blockActivationOnError: false,
    };

    expect(validateConfigSnapshot(snapshot, registry, permissive)).toContainEqual(
      expect.objectContaining({ code: 'MULTIPLE_ACTIVE_FORM_VERSIONS' }),
    );
    expect(() =>
      assertConfigActivationAllowed(snapshot, registry, permissive),
    ).toThrow(ConfigVersioningError);
    // W3.30: this is the difference between "policy issue" and "structurally broken":
    // even the full break-glass trio cannot waive a catalog invariant, because
    // applying such a snapshot corrupts state instead of merely changing it.
    expect(() =>
      assertConfigActivationAllowed(snapshot, registry, permissive, undefined, {
        acknowledgeValidationErrors: true,
        actorIsSuperAdmin: true,
      }),
    ).toThrow(ConfigVersioningError);
    try {
      assertConfigActivationAllowed(snapshot, registry, permissive);
    } catch (error) {
      expect(error).toMatchObject({
        code: configVersioningErrorCodes.validationFailed,
        context: { reason: 'mandatory-rule-violated', waivable: false },
      });
    }
  });
});

describe('diffConfigSnapshots', () => {
  it('reuses the deterministic change-log diff for snapshot JSON', () => {
    const before = createConfigSnapshotFixture();
    const after = createConfigSnapshotFixture({
      routing: {
        ...before.routing,
        rules: [
          {
            id: 'rule-1',
            originUnitId: 'ou-root',
            serviceId: 'service-vpn',
            groupId: 'group-hr',
          },
        ],
      },
    });
    const diff = diffConfigSnapshots(before, after);
    // W3.71 (`BA-clog-07`): the diff is still the change-log diff, but a list is
    // compared as one value, so the edited rule arrives as a replacement of
    // `routing.rules` rather than as a `groupId` row at position 0. The assertion
    // therefore names the list and both of its states — and proves the reuse by
    // reading what the change-log diff produces, not by matching a substring.
    expect(diff.changes).toEqual([
      {
        op: 'replace',
        path: '/routing/rules',
        before: before.routing.rules,
        after: after.routing.rules,
      },
    ]);
  });
});

describe('buildRollbackSnapshot', () => {
  it('copies the previous snapshot and records rollbackOfVersion', () => {
    const previous = createConfigSnapshotFixture();
    const rolled = buildRollbackSnapshot(previous, 3, '2026-09-14T09:00:00.000Z');
    expect(rolled.rollbackOfVersion).toBe(3);
    expect(rolled.routing).toEqual(previous.routing);
    expect(rolled.capturedAt).toBe('2026-09-14T09:00:00.000Z');
  });

  it('keeps live catalog rows missing from the historical target and rebases its hash', () => {
    const previous = createConfigSnapshotFixture();
    const current = createConfigSnapshotFixture({
      catalogStateHash: 'a'.repeat(64),
      catalog: {
        services: [
          ...previous.catalog.services,
          { ...previous.catalog.services[0]!, id: 'service-new', slug: 'new' },
        ],
      },
      forms: {
        versions: [
          ...previous.forms.versions,
          {
            ...previous.forms.versions[0]!,
            id: 'form-new',
            serviceId: 'service-new',
          },
        ],
      },
    });
    const historical = createConfigSnapshotFixture({
      catalog: {
        services: [
          { ...previous.catalog.services[0]!, name: 'Historical VPN' },
        ],
      },
    });

    const rolled = buildRollbackSnapshot(
      historical,
      3,
      '2026-09-14T09:00:00.000Z',
      current,
    );

    expect(rolled.catalog.services).toEqual([
      ...historical.catalog.services,
      current.catalog.services[1],
    ]);
    expect(rolled.catalog.services[0]?.name).toBe('Historical VPN');
    expect(rolled.forms.versions).toEqual(current.forms.versions);
    expect(rolled.catalogStateHash).toBe(current.catalogStateHash);
  });
});
