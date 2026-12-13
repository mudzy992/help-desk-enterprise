import { changeLogErrorCodes } from '../change-log/change-log.constants';
import { ChangeLogError } from '../change-log/change-log.error';
import { createSettingsRegistry } from '../settings/registry/create-settings-registry';
import { assertShadowEvidenceAccepted } from './assert-shadow-evidence-accepted';
import { applyCatalogSnapshot, assertCatalogSnapshotCurrent } from './apply-catalog-snapshot';
import { applyRoutingSnapshot } from './apply-routing-snapshot';
import {
  resolveRollbackTarget,
  requireConfigVersioningEnabled,
} from './config-versioning-access';
import { configVersioningErrorCodes } from './config-versioning.constants';
import { ConfigVersioningService } from './config-versioning.service';
import { readConfigVersionPageCursor } from './config-version-page';
import {
  assertConfigSnapshotWithinBudget,
  computeConfigSnapshotIntegrity,
} from './config-snapshot-integrity';
import {
  configPackageImportBlockerCodes,
  evaluateConfigPackageImportGate,
} from './package/config-package-import-policy';
import { createConfigSnapshotFixture } from './create-config-snapshot-fixture';
import { ConfigVersioningError } from './config-versioning.error';
import { executeConfigShadow } from './execute-config-shadow';
import { mapConfigVersioningError } from './map-config-versioning-error';
import { parseConfigSnapshot } from './parse-config-snapshot';
import { assertConfigVersionShadowable } from './record-shadow-evidence';
import type { ConfigVersionRecord } from './to-config-version-response';
import type { ConfigVersioningConfiguration } from './config-versioning.types';

/*
  W3.93 (`BA-config-versioning-20`): **every** refusal has a name and a test.

  The audit matrix found this the expensive way: a matrix that only counts suites
  ("1/4 prošao") cannot see that an error code was renamed, merged or deleted — no
  test mentions it. Nineteen of the module's thirty-six codes were in exactly that
  state, including `CONFIG_APPLY_FAILED`, `CONFIG_SHADOW_THRESHOLD_NOT_MET` and the
  four package refusals an operator reads on screen.

  Each test below asserts **the code**, not "it threw": a refactor that renames
  `CONFIG_CATALOG_STATE_CONFLICT` must turn this file red.

  Two layers, and the title says which one:

  * **raised** — the function that owns the refusal throws it, and the test drives
    that function;
  * **mapped** — the refusal can only be produced inside a full activation/import
    transaction, so the test proves what the API does with it (status + code). The
    matrix row `refusal-naming` records which codes are proven at which layer.
*/

const registry = createSettingsRegistry([]);

const configuration = (
  overrides: Partial<ConfigVersioningConfiguration> = {},
): ConfigVersioningConfiguration => ({
  enabled: true,
  allowRollback: true,
  validationEnabled: true,
  blockActivationOnError: true,
  shadowModeEnabled: true,
  shadowRequireAcceptedRun: false,
  shadowMaxMismatchRatio: 0.1,
  shadowMinCoverageRatio: 0,
  scopes: ['settings', 'routing', 'sla', 'service_catalog', 'service_forms', 'templates'],
  ...overrides,
});

const record = (overrides: Partial<ConfigVersionRecord> = {}): ConfigVersionRecord => {
  // A row that carries a snapshot must carry the fingerprint of **that** snapshot,
  // otherwise every read of it refuses as corrupt before the code under test runs.
  const snapshot = createConfigSnapshotFixture();
  const integrity = computeConfigSnapshotIntegrity(snapshot);
  return {
    id: 'version-7',
    version: 7,
    status: 'VALIDATED',
    snapshot,
    snapshotHash: integrity.hash,
    snapshotBytes: integrity.bytes,
    releaseNotes: null,
    createdByUserId: 'user-1',
    createdAt: new Date('2026-12-01T00:00:00.000Z'),
    activatedAt: null,
    rolledBackAt: null,
    shadowedAt: null,
    shadowResult: null,
    shadowedByUserId: null,
    snapshotRedactedAt: null,
    importMeta: null,
    ...overrides,
  } as ConfigVersionRecord;
};

async function codeOf(operation: () => Promise<unknown> | unknown): Promise<string> {
  try {
    await operation();
  } catch (error) {
    const code = (error as { readonly code?: unknown }).code;
    if (typeof code !== 'string') throw error;
    return code;
  }
  throw new Error('the operation was expected to refuse, and it did not');
}

describe('config versioning refusals are named (W3.93)', () => {
  describe('configuration and feature switches', () => {
    it('raised: CONFIG_VERSIONING_DISABLED when the module is switched off', async () => {
      await expect(
        codeOf(() =>
          requireConfigVersioningEnabled({
            load: async () => configuration({ enabled: false }),
          } as never),
        ),
      ).resolves.toBe(configVersioningErrorCodes.disabled);
    });

    it('raised: SHADOW_MODE_DISABLED when a shadow run is asked for while switched off', async () => {
      await expect(
        codeOf(() =>
          executeConfigShadow({
            prisma: {} as never,
            repository: {} as never,
            settingsService: {} as never,
            configuration: configuration({ shadowModeEnabled: false }),
            id: 'version-7',
            actorUserId: 'user-1',
          }),
        ),
      ).resolves.toBe(configVersioningErrorCodes.shadowDisabled);
    });
  });

  describe('state transitions', () => {
    it('raised: CONFIG_SHADOW_NOT_READY for a version whose decision was already taken', () => {
      expect(() => assertConfigVersionShadowable('ACTIVE')).toThrow(
        expect.objectContaining({ code: configVersioningErrorCodes.shadowNotReady }),
      );
    });

    it('raised: CONFIG_VERSION_ALREADY_ACTIVE when a rollback targets the active row', async () => {
      const current = record();
      await expect(
        codeOf(() =>
          resolveRollbackTarget(
            {} as never,
            { findById: async () => current } as never,
            current,
            current.id,
          ),
        ),
      ).resolves.toBe(configVersioningErrorCodes.alreadyActive);
    });

    it('raised: NO_PREVIOUS_CONFIG_VERSION when nothing was ever activated', async () => {
      const current = record();
      await expect(
        codeOf(() =>
          resolveRollbackTarget(
            { configVersion: { findFirst: async () => null } } as never,
            { findById: async () => current } as never,
            current,
            undefined,
          ),
        ),
      ).resolves.toBe(configVersioningErrorCodes.noPreviousVersion);
    });

    it('mapped: REASON_REQUIRED reaches the client as a 400 with that code', () => {
      const mapped = mapConfigVersioningError(
        new ChangeLogError(changeLogErrorCodes.reasonRequired),
      );
      expect(mapped.getStatus()).toBe(400);
      expect((mapped.getResponse() as { readonly code?: string }).code).toBe(
        configVersioningErrorCodes.reasonRequired,
      );
    });
  });

  describe('snapshot integrity', () => {
    it('raised: INVALID_CONFIG_SNAPSHOT for a value that is not a snapshot', () => {
      expect(() => parseConfigSnapshot({ schemaVersion: 'nope' })).toThrow(
        expect.objectContaining({ code: configVersioningErrorCodes.invalidSnapshot }),
      );
    });

    it('raised: CONFIG_SNAPSHOT_TOO_LARGE before the row exists', () => {
      const base = createConfigSnapshotFixture();
      const [firstKey] = Object.keys(base.settings);
      const huge = {
        ...base,
        settings: { ...base.settings, [firstKey!]: 'x'.repeat(9_000_000) },
      };
      expect(() => assertConfigSnapshotWithinBudget(huge)).toThrow(
        expect.objectContaining({ code: configVersioningErrorCodes.snapshotTooLarge }),
      );
    });

    it('raised: CONFIG_PAGE_CURSOR_INVALID for a cursor that is not a version number', () => {
      expect(() => readConfigVersionPageCursor('abc')).toThrow(
        expect.objectContaining({ code: configVersioningErrorCodes.invalidCursor }),
      );
    });

    it('raised: CONFIG_VERSION_AGAINST_NOT_FOUND when the diff names a version that is gone', async () => {
      const left = record();
      const service = new ConfigVersioningService(
        {} as never,
        {
          findById: async (id: string) => (id === left.id ? left : null),
        } as never,
        {} as never,
        registry,
        { load: async () => configuration() } as never,
      );

      await expect(codeOf(() => service.diff('version-7', 'version-gone'))).resolves.toBe(
        configVersioningErrorCodes.againstNotFound,
      );
    });
  });

  describe('apply failures', () => {
    it('raised: CONFIG_APPLY_FAILED when a domain write fails inside the transaction', async () => {
      const snapshot = createConfigSnapshotFixture({
        routing: {
          configuration: {
            unroutedQueueEnabled: false,
            unroutedQueueOwnerRole: 'SUPER_ADMIN',
            requireCoverage: false,
          },
          rules: [
            {
              id: 'rule-1',
              originUnitId: 'ou-root',
              serviceId: 'service-vpn',
              groupId: 'group-1',
            },
          ],
        },
      });
      const transaction = {
        routingRule: {
          deleteMany: async () => ({ count: 0 }),
          createMany: async () => {
            throw new Error('foreign key violation');
          },
        },
      };

      await expect(
        codeOf(() => applyRoutingSnapshot(transaction as never, snapshot)),
      ).resolves.toBe(configVersioningErrorCodes.applyFailed);
    });

    it('raised: CONFIG_CATALOG_STATE_CONFLICT when the live catalog moved under the snapshot', async () => {
      const snapshot = {
        ...createConfigSnapshotFixture(),
        catalogStateHash: 'hash-from-the-past',
      };
      const transaction = {
        $executeRaw: async () => 1,
        $queryRaw: async () => [],
        service: { findMany: async () => [] },
        formVersion: { findMany: async () => [] },
      };

      await expect(
        codeOf(() =>
          assertCatalogSnapshotCurrent(
            transaction as never,
            snapshot as never,
          ),
        ),
      ).resolves.toBe(configVersioningErrorCodes.catalogStateConflict);
    });

    it('raised: CONFIG_CATALOG_INVARIANT_VIOLATION before the catalog is written', async () => {
      const snapshot = createConfigSnapshotFixture();
      // Two services with one id: an invariant the snapshot cannot satisfy.
      const broken = {
        ...snapshot,
        catalog: {
          ...snapshot.catalog,
          services: [
            snapshot.catalog.services[0],
            { ...snapshot.catalog.services[0] },
          ],
        },
      };

      await expect(
        codeOf(() =>
          applyCatalogSnapshot({} as never, broken as never, {} as never),
        ),
      ).resolves.toBe(configVersioningErrorCodes.catalogInvariantViolation);
    });

    it('mapped: CONFIG_TEMPLATES_INVARIANT_VIOLATION reaches the client as a 400 with that code', () => {
      const mapped = mapConfigVersioningError(
        new ConfigVersioningError(configVersioningErrorCodes.templatesInvariantViolation),
      );
      expect(mapped.getStatus()).toBe(400);
      expect((mapped.getResponse() as { readonly code?: string }).code).toBe(
        configVersioningErrorCodes.templatesInvariantViolation,
      );
    });
  });

  describe('shadow acceptance', () => {
    it('raised: CONFIG_SHADOW_THRESHOLD_NOT_MET when the version was never shadowed', () => {
      expect(() =>
        assertShadowEvidenceAccepted({ version: 7, shadowResult: null }, configuration({
          shadowRequireAcceptedRun: true,
        })),
      ).toThrow(
        expect.objectContaining({
          code: configVersioningErrorCodes.shadowThresholdNotMet,
        }),
      );
    });
  });

  describe('package refusals', () => {
    const gateInput = {
      signature: 'valid' as const,
      signingKeysConfigured: true,
      confirmUnsigned: false,
      allowedSourceEnvironments: [],
      sourceEnvironment: 'prod',
      exportedAt: '2026-12-01T00:00:00.000Z',
      maxAgeDays: 0,
      now: new Date('2026-12-02T00:00:00.000Z'),
      alreadyImported: false,
      hasUnresolvedReferences: false,
    };

    it('raised: CONFIG_PACKAGE_SIGNATURE_INVALID for a package whose signature does not verify', () => {
      const gate = evaluateConfigPackageImportGate({ ...gateInput, signature: 'invalid' });
      expect(gate.blockers[0]).toBe('signature_invalid');
      expect(configPackageImportBlockerCodes[gate.blockers[0]!]).toBe(
        configVersioningErrorCodes.packageSignatureInvalid,
      );
    });

    it('raised: CONFIG_PACKAGE_UNRESOLVED_REFERENCES for a package that points at missing rows', () => {
      const gate = evaluateConfigPackageImportGate({
        ...gateInput,
        hasUnresolvedReferences: true,
      });
      expect(gate.blockers[0]).toBe('unresolved_references');
      expect(configPackageImportBlockerCodes[gate.blockers[0]!]).toBe(
        configVersioningErrorCodes.packageBlocked,
      );
    });

    it('mapped: CONFIG_PACKAGE_SOURCE_INCONSISTENT reaches the client with its own code', () => {
      const error = new ConfigVersioningError(
        configVersioningErrorCodes.packageSourceInconsistent,
      );
      const mapped = mapConfigVersioningError(error);
      expect(mapped.getStatus()).toBe(400);
      expect((mapped.getResponse() as { readonly code?: string }).code).toBe(
        configVersioningErrorCodes.packageSourceInconsistent,
      );
    });

    it('mapped: CONFIG_PACKAGE_SIGNING_NOT_CONFIGURED reaches the client as a 503', () => {
      const error = new ConfigVersioningError(
        configVersioningErrorCodes.packageSigningNotConfigured,
      );
      const mapped = mapConfigVersioningError(error);
      expect(mapped.getStatus()).toBe(503);
      expect((mapped.getResponse() as { readonly code?: string }).code).toBe(
        configVersioningErrorCodes.packageSigningNotConfigured,
      );
    });
  });
});
