import { ConfigVersioningService } from './config-versioning.service';
import { configVersioningErrorCodes, configVersioningScopes } from './config-versioning.constants';
import { ConfigVersioningError } from './config-versioning.error';
import { createConfigSnapshotFixture } from './create-config-snapshot-fixture';
import { assertConfigActivationAllowed } from './config-versioning-access';
import { validateConfigSnapshot } from './validate-config-snapshot';
import type { ConfigVersioningConfiguration } from './config-versioning.types';
import { createSettingsRegistry } from '../settings/registry/create-settings-registry';

/*
 * W3.30 (`BA-config-versioning-03`): two switches used to remove the validation
 * gate. `validationEnabled = false` made `validateConfigSnapshot` return only the
 * mandatory checks - which is how a DRAFT nobody had looked at became VALIDATED and
 * then ACTIVE. `blockActivationOnError = false` let activation walk past the issues
 * it *had* found. These tests pin the new rule: validation always runs, and the only
 * door is an explicit break-glass activation that needs the installation's consent,
 * a SUPER_ADMIN actor, and a per-request acknowledgment.
 */
const registry = createSettingsRegistry([]);

const configuration = (overrides: Partial<ConfigVersioningConfiguration> = {}): ConfigVersioningConfiguration => ({
  enabled: true,
  allowRollback: true,
  validationEnabled: true,
  blockActivationOnError: true,
  shadowModeEnabled: true,
  shadowRequireAcceptedRun: false,
  shadowMaxMismatchRatio: 0.1,
  shadowMinCoverageRatio: 0,
  scopes: [configVersioningScopes.routing],
  ...overrides,
});

const uncoveredRouting = createConfigSnapshotFixture({
  routing: {
    configuration: {
      unroutedQueueEnabled: false,
      unroutedQueueOwnerRole: 'SUPER_ADMIN',
      requireCoverage: true,
    },
    rules: [],
  },
});

describe('config activation validation gate (W3.30)', () => {
  it('validates every domain even when the switch says validation is disabled', () => {
    // The regression this finding was about: with `validationEnabled = false` the
    // snapshot came back clean, `validate` promoted DRAFT -> VALIDATED, and the
    // destructive apply ran unverified.
    const issues = validateConfigSnapshot(
      uncoveredRouting,
      registry,
      configuration({ validationEnabled: false }),
    );

    expect(issues).toContainEqual(expect.objectContaining({ code: 'ROUTING_UNCOVERED' }));
  });

  it('refuses a clean-looking activation when the issues are real', () => {
    expect(() =>
      assertConfigActivationAllowed(
        uncoveredRouting,
        registry,
        configuration({ validationEnabled: false }),
      ),
    ).toThrow(ConfigVersioningError);
  });

  it('does not let the acknowledgment alone open the door', () => {
    // `blockActivationOnError` is still true by default: an acknowledgment without
    // the installation's consent waives nothing.
    expect(() =>
      assertConfigActivationAllowed(
        uncoveredRouting,
        registry,
        configuration(),
        undefined,
        { acknowledgeValidationErrors: true, actorIsSuperAdmin: true },
      ),
    ).toThrow(
      expect.objectContaining({
        code: configVersioningErrorCodes.validationFailed,
        context: { reason: 'validation-blocked', waivable: false },
      }),
    );
  });

  it('does not let a scoped settings writer break the gate for themselves', () => {
    expect(() =>
      assertConfigActivationAllowed(
        uncoveredRouting,
        registry,
        configuration({ blockActivationOnError: false }),
        undefined,
        { acknowledgeValidationErrors: true, actorIsSuperAdmin: false },
      ),
    ).toThrow(
      expect.objectContaining({
        context: { reason: 'break-glass-required', waivable: true },
      }),
    );
  });

  it('needs the acknowledgment even for a SUPER_ADMIN once the hatch is open', () => {
    expect(() =>
      assertConfigActivationAllowed(
        uncoveredRouting,
        registry,
        configuration({ blockActivationOnError: false }),
        undefined,
        { actorIsSuperAdmin: true },
      ),
    ).toThrow(ConfigVersioningError);
  });

  it('waives the issues only for the full trio, and reports what it waived', () => {
    const verdict = assertConfigActivationAllowed(
      uncoveredRouting,
      registry,
      configuration({ blockActivationOnError: false }),
      undefined,
      { acknowledgeValidationErrors: true, actorIsSuperAdmin: true },
    );

    expect(verdict.issues).toContainEqual(expect.objectContaining({ code: 'ROUTING_UNCOVERED' }));
    expect(verdict.waived.map((issue) => issue.code)).toEqual(['ROUTING_UNCOVERED']);
    expect(verdict.breakGlassAvailable).toBe(true);
  });
});

describe('ConfigVersioningService.validate (W3.30)', () => {
  /*
    W3.92 (`BA-config-versioning-19`) added the audit row, so this path needs a client
    the **real** writer can run against - the registry and the allowlist stay in play.
  */
  function auditClient() {
    const rows: Record<string, unknown>[] = [];
    return {
      rows,
      $executeRaw: jest.fn(async () => 1),
      auditLog: {
        findFirst: jest.fn(async () => null),
        create: jest.fn(async ({ data }: { data: Record<string, unknown> }) => {
          rows.push(data);
          return data;
        }),
      },
    };
  }

  it('leaves the DRAFT in DRAFT when the snapshot has issues, whatever the switch says', async () => {
    const updateStatus = jest.fn().mockResolvedValue(undefined);
    const client = auditClient();
    const service = new ConfigVersioningService(
      client as never,
      {
        findById: jest.fn().mockResolvedValue({
          id: 'version-1',
          version: 1,
          status: 'DRAFT',
          snapshot: uncoveredRouting,
        }),
        updateStatus,
      } as never,
      {} as never,
      registry,
      {
        load: jest.fn().mockResolvedValue(configuration({ validationEnabled: false })),
      } as never,
    );

    const result = await service.validate('version-1');

    expect(result.valid).toBe(false);
    expect(result.errors).toContainEqual(expect.objectContaining({ code: 'ROUTING_UNCOVERED' }));
    // The whole point: no promotion.
    expect(updateStatus).not.toHaveBeenCalled();
    // W3.92: and the `no` is on the record, with the code that caused it.
    expect(client.rows).toHaveLength(1);
    expect(client.rows[0]).toMatchObject({
      action: 'config_version.validate',
      entityId: 'version-1',
      metadata: { valid: false, status: 'DRAFT', version: 1 },
    });
    expect((client.rows[0]!.metadata as { codes: string[] }).codes).toContain(
      'ROUTING_UNCOVERED',
    );
  });
});
