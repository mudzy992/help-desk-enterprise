import { createConfigSnapshotFixture } from './create-config-snapshot-fixture';
import {
  toConfigVersionDetailResponse,
  toConfigVersionResponse,
  type ConfigVersionRecord,
} from './to-config-version-response';

/*
 * W3.64 (`BA-config-versioning-12`): the screen reads the recorded run from the
 * response. The column is JSON written by this release *and* by older ones, so the
 * mapper has to be just as careful as the activation gate.
 */

const snapshot = createConfigSnapshotFixture();

function record(overrides: Partial<ConfigVersionRecord> = {}): ConfigVersionRecord {
  return {
    id: 'version-7',
    version: 7,
    status: 'SHADOW',
    snapshot,
    releaseNotes: null,
    createdByUserId: 'user-1',
    activatedAt: null,
    createdAt: new Date('2026-12-07T08:00:00.000Z'),
    updatedAt: new Date('2026-12-07T08:00:00.000Z'),
    importMeta: null,
    shadowedAt: null,
    shadowedByUserId: null,
    shadowResult: null,
    ...overrides,
  };
}

/*
 * W3.68 (`BA-config-versioning-16`): an expired version is still a version. The response
 * has to say so, otherwise the screen shows the (now empty) snapshot as the real
 * configuration of that moment.
 */
describe('expired snapshot', () => {
  it('reports when the retention policy emptied the snapshot', () => {
    const redactedAt = new Date('2027-02-01T03:00:00.000Z');
    const response = toConfigVersionResponse(record({ snapshotRedactedAt: redactedAt }));
    expect(response.snapshotRedactedAt).toBe(redactedAt.toISOString());
    // A retained row says null; the field is present on every row, so a client never
    // has to guess whether the server is old.
    expect(toConfigVersionResponse(record()).snapshotRedactedAt).toBeNull();
  });
});

const stored = {
  sampleSize: 200,
  routingGroupMismatches: 3,
  slaRuleMismatches: 2,
  ticketsWithMismatch: 4,
  mismatchRatio: 0.02,
  maxMismatchRatio: 0.1,
  policyVersion: 2,
coverage: {
  windowSize: 200,
  strata: 1,
  coveredStrata: 1,
  ratio: 1,
  dimensions: {
    originUnit: { strata: 1, covered: 1, ratio: 1 },
    service: { strata: 1, covered: 1, ratio: 1 },
    priority: { strata: 1, covered: 1, ratio: 1 },
  },
},
minCoverageRatio: 0,
  accepted: true,
  reason: 'accepted',
  runAt: '2026-12-07T09:00:00.000Z',
  actorUserId: 'user-1',
};

describe('toConfigVersionResponse shadow evidence (BA-config-versioning-12)', () => {
  it('returns null when the version was never shadowed', () => {
    expect(toConfigVersionResponse(record()).shadow).toBeNull();
  });

  it('returns the recorded run so a reload does not erase it', () => {
    const response = toConfigVersionResponse(
      record({ shadowedAt: new Date('2026-12-07T09:00:00.000Z'), shadowResult: stored }),
    );

    expect(response.shadow).toEqual(stored);
  });

  it('falls back to the row columns for the actor when the JSON omitted it', () => {
    const { actorUserId: _omitted, ...withoutActor } = stored;
    const response = toConfigVersionResponse(
      record({
        shadowedAt: new Date('2026-12-07T09:00:00.000Z'),
        shadowedByUserId: 'user-9',
        shadowResult: withoutActor,
      }),
    );

    expect(response.shadow?.actorUserId).toBe('user-9');
  });

  it('ignores a malformed stored result instead of failing the whole list', () => {
    const response = toConfigVersionResponse(
      record({ shadowedAt: new Date('2026-12-07T09:00:00.000Z'), shadowResult: { accepted: 'yes' } }),
    );

    expect(response.shadow).toBeNull();
  });

  it('carries the evidence into the detail response as well', () => {
    const detail = toConfigVersionDetailResponse(
      record({ shadowedAt: new Date('2026-12-07T09:00:00.000Z'), shadowResult: stored }),
      snapshot,
    );

    expect(detail.shadow?.accepted).toBe(true);
    expect(detail.snapshot).toBe(snapshot);
  });
});
