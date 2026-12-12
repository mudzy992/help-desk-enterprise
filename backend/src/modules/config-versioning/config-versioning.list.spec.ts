import { ConfigVersioningService } from './config-versioning.service';
import { computeConfigSnapshotIntegrity } from './config-snapshot-integrity';
import { configSnapshotLimits, configVersioningErrorCodes } from './config-versioning.constants';
import { ConfigVersioningError } from './config-versioning.error';
import { createConfigSnapshotFixture } from './create-config-snapshot-fixture';
import { createSettingsRegistry } from '../settings/registry/create-settings-registry';
import type { ConfigSnapshot } from './config-versioning.types';
import type { ConfigVersionRecord } from './to-config-version-response';

/*
 * W3.67 (`BA-config-versioning-15`): three defects with one cause - nothing bounded or
 * fingerprinted the snapshot a row carries.
 *
 *   1. `list` returned the whole table and parsed every row, so one malformed historical
 *      snapshot failed the request and the operator saw an empty screen.
 *   2. `get`/`diff`/`validate`/`activate` rendered and applied whatever JSON was in the
 *      column, including a row edited outside the application.
 *   3. `diff` copied both snapshots into the answer with no size or change budget.
 */
const configuration = {
  enabled: true,
  allowRollback: true,
  validationEnabled: true,
  blockActivationOnError: true,
  shadowModeEnabled: true,
  shadowRequireAcceptedRun: false,
  shadowMaxMismatchRatio: 0.1,
  shadowMinCoverageRatio: 0,
  scopes: ['settings', 'routing', 'sla', 'service_catalog', 'service_forms', 'templates'],
};

const registry = createSettingsRegistry([]);
const snapshot = createConfigSnapshotFixture();

function row(version: number, overrides: Partial<ConfigVersionRecord> = {}): ConfigVersionRecord {
  const integrity = computeConfigSnapshotIntegrity(snapshot);
  return {
    id: `version-${version}`,
    version,
    status: 'DRAFT',
    snapshot,
    releaseNotes: null,
    createdByUserId: null,
    activatedAt: null,
    createdAt: new Date('2026-12-07T08:00:00.000Z'),
    updatedAt: new Date('2026-12-07T08:00:00.000Z'),
    importMeta: null,
    shadowedAt: null,
    shadowedByUserId: null,
    shadowResult: null,
    snapshotHash: integrity.hash,
    snapshotBytes: integrity.bytes,
    ...overrides,
  };
}

function serviceWith(rows: readonly ConfigVersionRecord[], rowsForId: Map<string, ConfigVersionRecord>) {
  const listPage = jest.fn(async () => [...rows]);
  const findById = jest.fn(async (id: string) => rowsForId.get(id) ?? null);
  const service = new ConfigVersioningService(
    {} as never,
    { listPage, findById } as never,
    {} as never,
    registry,
    { load: jest.fn(async () => configuration) } as never,
  );
  return { service, listPage };
}

describe('config version list (W3.67)', () => {
  it('returns one page and says there is more, without parsing the extra row', async () => {
    const rows = [row(9), row(8), row(7)];
    const { service, listPage } = serviceWith(rows, new Map());

    const page = await service.list({ limit: 2 });

    expect(listPage).toHaveBeenCalledWith({ limit: 2, beforeVersion: null, status: null });
    expect(page.items.map((item) => item.version)).toEqual([9, 8]);
    expect(page.hasMore).toBe(true);
    expect(page.nextCursor).toBe('8');
    expect(page.items[0]).toMatchObject({ snapshotIntegrity: 'ok' });
    // The snapshot itself never leaves the server in a list row.
    expect(page.items[0]).not.toHaveProperty('snapshot');
  });

  it('passes the cursor and the status filter through', async () => {
    const { service, listPage } = serviceWith([row(4)], new Map());

    await service.list({ limit: 10, cursor: '5', status: 'ACTIVE' });

    expect(listPage).toHaveBeenCalledWith({
      limit: 10,
      beforeVersion: 5,
      status: 'ACTIVE',
    });
  });

  it('renders a corrupt row as corrupt instead of failing the whole page', async () => {
    const integrity = computeConfigSnapshotIntegrity(snapshot);
    const tampered = { ...snapshot, capturedAt: '2026-12-07T00:00:00.000Z' };
    const broken = row(8, {
      snapshot: tampered,
      snapshotHash: integrity.hash,
      snapshotBytes: integrity.bytes,
    });
    const { service } = serviceWith([row(9), broken], new Map());

    const page = await service.list();

    expect(page.items.map((item) => item.snapshotIntegrity)).toEqual(['ok', 'corrupt']);
    expect(page.items[1]).toMatchObject({ rollbackOfVersion: null, version: 8 });
  });

  it('refuses a cursor that is not a version number', async () => {
    const { service, listPage } = serviceWith([], new Map());

    await expect(service.list({ cursor: 'yesterday' })).rejects.toMatchObject({
      code: configVersioningErrorCodes.invalidCursor,
    });
    expect(listPage).not.toHaveBeenCalled();
  });
});

describe('snapshot integrity on read (W3.67)', () => {
  it('refuses to return a tampered snapshot', async () => {
    const integrity = computeConfigSnapshotIntegrity(snapshot);
    const tampered = { ...snapshot, capturedAt: '2020-01-01T00:00:00.000Z' };
    const record = row(3, {
      snapshot: tampered,
      snapshotHash: integrity.hash,
      snapshotBytes: integrity.bytes,
    });
    const { service } = serviceWith([record], new Map([[record.id, record]]));

    await expect(service.get(record.id)).rejects.toBeInstanceOf(ConfigVersioningError);
    await expect(service.get(record.id)).rejects.toMatchObject({
      code: configVersioningErrorCodes.snapshotCorrupted,
    });
  });

  it('still reads a row that predates the hash', async () => {
    const legacy = row(3, { snapshotHash: null, snapshotBytes: null });
    const { service } = serviceWith([legacy], new Map([[legacy.id, legacy]]));

    const detail = await service.get(legacy.id);

    expect(detail.snapshotIntegrity).toBe('untracked');
    expect(detail.snapshot.capturedAt).toBe(snapshot.capturedAt);
  });
});

function settingsSnapshot(keys: readonly string[]): ConfigSnapshot {
  const settings: Record<string, boolean> = {};
  for (const key of keys) settings[key] = true;
  return createConfigSnapshotFixture({ settings });
}

describe('diff budgets (W3.67)', () => {
  it('refuses to diff when one side no longer matches its hash', async () => {
    const integrity = computeConfigSnapshotIntegrity(snapshot);
    const tampered = row(2, {
      snapshot: { ...snapshot, capturedAt: '2021-01-01T00:00:00.000Z' },
      snapshotHash: integrity.hash,
      snapshotBytes: integrity.bytes,
    });
    const left = row(3);
    const { service } = serviceWith([left, tampered], new Map([
      [left.id, left],
      [tampered.id, tampered],
    ]));

    await expect(service.diff(left.id, tampered.id)).rejects.toMatchObject({
      code: configVersioningErrorCodes.snapshotCorrupted,
    });
  });

  it('refuses a diff whose two snapshots exceed the carry budget', async () => {
    const big = settingsSnapshot(['private.big.payload']);
    const oversized = { ...big, settings: { ...big.settings, 'private.big.payload': 'x'.repeat(64) } };
    const integrity = computeConfigSnapshotIntegrity(oversized);
    const left = row(3, {
      snapshot: oversized,
      snapshotHash: integrity.hash,
      snapshotBytes: configSnapshotLimits.diffMaxBytes + 1,
    });
    const right = row(2);
    const { service } = serviceWith([], new Map([
      [left.id, left],
      [right.id, right],
    ]));

    await expect(service.diff(left.id, right.id)).rejects.toMatchObject({
      code: configVersioningErrorCodes.snapshotTooLarge,
    });
  });

  it('refuses a diff with more changed paths than one answer may carry', async () => {
    // 3 000 settings on each side that do not overlap: ~6 000 changed paths, well over
    // the 5 000 budget, and each side is only a few dozen kilobytes.
    const leftSnapshot = settingsSnapshot(
      Array.from({ length: 3_000 }, (_, index) => `private.left.setting${index}`),
    );
    const rightSnapshot = settingsSnapshot(
      Array.from({ length: 3_000 }, (_, index) => `private.right.setting${index}`),
    );
    const leftIntegrity = computeConfigSnapshotIntegrity(leftSnapshot);
    const rightIntegrity = computeConfigSnapshotIntegrity(rightSnapshot);
    const left = row(2, {
      snapshot: leftSnapshot,
      snapshotHash: leftIntegrity.hash,
      snapshotBytes: leftIntegrity.bytes,
    });
    const right = row(1, {
      snapshot: rightSnapshot,
      snapshotHash: rightIntegrity.hash,
      snapshotBytes: rightIntegrity.bytes,
    });
    const { service } = serviceWith([], new Map([
      [left.id, left],
      [right.id, right],
    ]));

    try {
      await service.diff(left.id, right.id);
      throw new Error('expected CONFIG_DIFF_TOO_LARGE');
    } catch (error) {
      expect(error).toBeInstanceOf(ConfigVersioningError);
      expect((error as ConfigVersioningError).code).toBe(
        configVersioningErrorCodes.diffTooLarge,
      );
      expect((error as ConfigVersioningError).context).toMatchObject({
        maxChanges: configSnapshotLimits.diffMaxChanges,
      });
    }
  });
});
