import { createConfigSnapshotFixture } from './create-config-snapshot-fixture';
import { computeShadowDiff } from './compute-shadow-diff';

describe('computeShadowDiff', () => {
  it('counts a ticket whose routing and SLA both changed once', () => {
    const active = createConfigSnapshotFixture();
    const candidate = createConfigSnapshotFixture({
      routing: {
        ...active.routing,
        rules: [
          { id: 'rule-1', originUnitId: 'ou-root', serviceId: 'service-vpn', groupId: 'group-other' },
        ],
      },
      sla: {
        ...active.sla,
        rules: active.sla.rules.map((rule) =>
          rule.priority === 'LOW' ? { ...rule, id: 'rule-LOW-new' } : rule,
        ),
      },
    });

    const diff = computeShadowDiff(active, candidate, [
      { originUnitId: 'ou-root', serviceId: 'service-vpn', priority: 'LOW' },
    ]);

    expect(diff).toEqual({
      sampleSize: 1,
      routingGroupMismatches: 1,
      slaRuleMismatches: 1,
      ticketsWithMismatch: 1,
    });
  });

  it('counts routing and SLA mismatches without mutating snapshots', () => {
    const active = createConfigSnapshotFixture();
    const candidate = createConfigSnapshotFixture({
      routing: {
        ...active.routing,
        rules: [
          {
            id: 'rule-1',
            originUnitId: 'ou-root',
            serviceId: 'service-vpn',
            groupId: 'group-other',
          },
        ],
      },
      sla: {
        ...active.sla,
        rules: active.sla.rules.map((rule) =>
          rule.priority === 'HIGH'
            ? { ...rule, id: 'rule-HIGH-new', responseMinutes: 10 }
            : rule,
        ),
      },
    });
    const frozenActive = JSON.stringify(active);
    const frozenCandidate = JSON.stringify(candidate);
    const diff = computeShadowDiff(active, candidate, [
      { originUnitId: 'ou-root', serviceId: 'service-vpn', priority: 'HIGH' },
      { originUnitId: 'ou-root', serviceId: 'service-vpn', priority: 'LOW' },
    ]);
    expect(diff.sampleSize).toBe(2);
    expect(diff.routingGroupMismatches).toBe(2);
    expect(diff.slaRuleMismatches).toBe(1);
    // W3.64: the acceptance ratio counts tickets, not counter increments - the HIGH
    // ticket changed both group and SLA and is still one ticket.
    expect(diff.ticketsWithMismatch).toBe(2);
    expect(JSON.stringify(active)).toBe(frozenActive);
    expect(JSON.stringify(candidate)).toBe(frozenCandidate);
  });
});
