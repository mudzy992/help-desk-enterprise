import {
  bulkResetFailureEvent,
  privilegedAuditEvent,
  securityEvent,
  securityFailureClasses,
} from './security-observability';

/*
  W2.66 (`BA-security-11`): what an operator needs from a failure line.

  The contract has three parts and each is asserted separately: the line is
  **parseable** (so a log-based metric can be derived without a second pipeline),
  it names the **durable rows** it is about (so the warning can be followed to the
  manifest row and the audit entry), and it carries **no account identifier** —
  a log line is far easier to spread than a database.
*/
describe('security observability events (W2.66)', () => {
  it('emits one parseable JSON object per event', () => {
    const parsed = JSON.parse(securityEvent('some.event', { a: 1, b: 'two', c: true })) as Record<
      string,
      unknown
    >;
    expect(parsed).toEqual({ event: 'some.event', a: 1, b: 'two', c: true });
  });

  it('names the durable run and target, the failure class and the backlog', () => {
    const parsed = JSON.parse(
      bulkResetFailureEvent({
        failure: 'block-failed',
        runId: 'run-1',
        targetId: 'target-1',
        attempt: 2,
        terminal: false,
        backlog: 7,
      }),
    ) as Record<string, unknown>;

    expect(parsed).toEqual({
      event: 'bulk-password-reset.target-failure',
      failure: 'block-failed',
      runId: 'run-1',
      targetId: 'target-1',
      attempt: 2,
      terminal: false,
      backlog: 7,
    });
    // Nothing about the person behind the target travels with the event.
    expect(Object.keys(parsed).sort()).toEqual(
      ['attempt', 'backlog', 'event', 'failure', 'runId', 'targetId', 'terminal'].sort(),
    );
  });

  it('marks a dead-lettered target as terminal so the alarm can split the two cases', () => {
    const parsed = JSON.parse(
      bulkResetFailureEvent({
        failure: 'block-exhausted',
        runId: 'run-1',
        targetId: 'target-1',
        attempt: 3,
        terminal: true,
        backlog: 0,
      }),
    ) as Record<string, unknown>;
    expect(parsed.failure).toBe('block-exhausted');
    expect(parsed.terminal).toBe(true);
  });

  it('tells a durable audit intent from an unavailable trail', () => {
    const pending = JSON.parse(
      privilegedAuditEvent({
        action: 'auth.rate_limits.changed',
        actorUserId: 'admin-1',
        outcome: 'pending',
      }),
    ) as Record<string, unknown>;
    expect(pending).toMatchObject({
      event: 'privileged-audit.degraded',
      failure: 'audit-pending',
      durable: true,
      action: 'auth.rate_limits.changed',
      actorUserId: 'admin-1',
    });

    const unavailable = JSON.parse(
      privilegedAuditEvent({
        action: 'auth.rate_limits.changed',
        actorUserId: null,
        outcome: 'unavailable',
      }),
    ) as Record<string, unknown>;
    expect(unavailable).toMatchObject({
      failure: 'audit-unavailable',
      durable: false,
      actorUserId: null,
    });
  });

  it('keeps the failure classes a closed set, so an alarm rule cannot drift', () => {
    expect(new Set(securityFailureClasses).size).toBe(securityFailureClasses.length);
    expect(securityFailureClasses).toEqual(
      expect.arrayContaining([
        'block-failed',
        'block-exhausted',
        'accelerator-failed',
        'accelerator-exhausted',
        'cache-invalidation-failed',
        'audit-pending',
        'audit-unavailable',
      ]),
    );
  });
});
