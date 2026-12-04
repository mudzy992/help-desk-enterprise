import { applyConfigSnapshot } from './apply-config-snapshot';
import { applyCatalogSnapshot } from './apply-catalog-snapshot';
import { applyRoutingSnapshot } from './apply-routing-snapshot';
import { applySettingsSnapshot } from './apply-settings-snapshot';
import { applySlaSnapshot } from './apply-sla-snapshot';
import { applyTemplatesSnapshot } from './apply-templates-snapshot';
import { configVersioningErrorCodes } from './config-versioning.constants';
import { createConfigSnapshotFixture } from './create-config-snapshot-fixture';
import { verifyAppliedConfigSnapshot } from './verify-applied-config-snapshot';
import type { ConfigSnapshot } from './config-versioning.types';

/*
 * W3.29 (`BA-config-versioning-06`): an out-of-scope domain must not be touched at
 * all. The dangerous one is `routing`, a replace domain: applying a snapshot that
 * carries no rules (because routing was never in its scope) would delete every
 * rule in the database. This spec is that sentence, executable.
 */
jest.mock('./apply-settings-snapshot', () => ({
  applySettingsSnapshot: jest.fn(async () => undefined),
}));
jest.mock('./apply-routing-snapshot', () => ({
  applyRoutingSnapshot: jest.fn(async () => undefined),
}));
jest.mock('./apply-sla-snapshot', () => ({
  applySlaSnapshot: jest.fn(async () => undefined),
}));
jest.mock('./apply-catalog-snapshot', () => ({
  applyCatalogSnapshot: jest.fn(async (_transaction, snapshot: ConfigSnapshot) => ({
    catalog: snapshot.catalog,
    forms: snapshot.forms,
    catalogStateHash: 'hash',
  })),
  assertCatalogSnapshotCurrent: jest.fn(async () => undefined),
}));
jest.mock('./apply-templates-snapshot', () => ({
  applyTemplatesSnapshot: jest.fn(async () => undefined),
}));
jest.mock('./load-current-service-lifecycle-configuration', () => ({
  loadCurrentServiceLifecycleConfiguration: jest.fn(async () => ({})),
}));
jest.mock('./verify-applied-config-snapshot', () => ({
  verifyAppliedConfigSnapshot: jest.fn(async () => undefined),
}));

const snapshot = createConfigSnapshotFixture();
const registry = {} as never;
const audit = { reason: 'E2E', actorUserId: 'user-1' };

describe('applyConfigSnapshot scoping', () => {
  beforeEach(() => {
    jest.clearAllMocks();
  });

  it('skips every domain that is out of scope instead of writing it', async () => {
    await applyConfigSnapshot({} as never, snapshot, registry, audit, {
      domains: ['settings'],
    });

    expect(applySettingsSnapshot).toHaveBeenCalledTimes(1);
    expect(applyRoutingSnapshot).not.toHaveBeenCalled();
    expect(applySlaSnapshot).not.toHaveBeenCalled();
    expect(applyCatalogSnapshot).not.toHaveBeenCalled();
    expect(applyTemplatesSnapshot).not.toHaveBeenCalled();
  });

  it('verifies parity for exactly the domains it applied', async () => {
    await applyConfigSnapshot({} as never, snapshot, registry, audit, {
      domains: ['settings', 'sla'],
    });

    expect(verifyAppliedConfigSnapshot).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({ domains: ['settings', 'sla'] }),
    );
  });

  it('refuses the activation when a phase produced less than the snapshot carried', async () => {
    // W3.33 (`BA-config-versioning-11`): parity compares applied against live, so it
    // cannot see a row that both sides are missing. The checker runs first.
    const applied = {
      catalog: { services: [] },
      forms: { versions: [] },
      catalogStateHash: 'hash',
    };
    (applyCatalogSnapshot as jest.Mock).mockResolvedValueOnce(applied);

    await expect(
      applyConfigSnapshot({} as never, snapshot, registry, audit, { domains: ['catalog'] }),
    ).rejects.toMatchObject({
      code: configVersioningErrorCodes.applyIncomplete,
      details: expect.arrayContaining([
        expect.objectContaining({ path: 'catalog.services.service-vpn' }),
      ]),
    });
    expect(verifyAppliedConfigSnapshot).not.toHaveBeenCalled();
  });

  it('keeps applying everything when no scope is given (non-activation callers)', async () => {
    await applyConfigSnapshot({} as never, snapshot, registry, audit);

    expect(applySettingsSnapshot).toHaveBeenCalledTimes(1);
    expect(applyRoutingSnapshot).toHaveBeenCalledTimes(1);
    expect(applySlaSnapshot).toHaveBeenCalledTimes(1);
    expect(applyTemplatesSnapshot).toHaveBeenCalledTimes(1);
  });
});
