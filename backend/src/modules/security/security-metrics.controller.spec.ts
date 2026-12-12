import { AUTHORIZATION_REQUIRED_ROLES_KEY } from '../authorization/authorization.constants';
import { SecurityMetricsController } from './security-metrics.controller';

/*
  Paket 5.4.0-e: the admin monitoring graph reads aggregated counters — never a
  person. These tests lock the access model and the `no-store` answer; the
  aggregation itself is covered where it lives
  (`login-security-metrics.service.spec.ts`).
*/
describe('SecurityMetricsController', () => {
  it('is restricted to the SuperAdmin role', () => {
    expect(
      Reflect.getMetadata(AUTHORIZATION_REQUIRED_ROLES_KEY, SecurityMetricsController),
    ).toEqual(['SUPER_ADMIN']);
  });

  it('answers with Cache-Control: no-store', () => {
    const headers = Reflect.getMetadata(
      '__headers__',
      SecurityMetricsController.prototype.lastHour,
    ) as readonly { readonly name: string; readonly value: string }[];
    expect(headers).toEqual([{ name: 'Cache-Control', value: 'no-store' }]);
  });

  it('returns the snapshot of the last hour unchanged', async () => {
    const snapshot = {
      generatedAt: '2026-10-11T20:00:00.000Z',
      windowSeconds: 3600,
      metrics: {
        'login-429': { total: 3, peakPerMinute: 2, points: [] },
        'login-account-delays': { total: 12, peakPerMinute: 4, points: [] },
        'mfa-failures': { total: 1, peakPerMinute: 1, points: [] },
        'hibp-skipped': { total: 0, peakPerMinute: 0, points: [] },
      },
    };
    const lastHour = jest.fn().mockResolvedValue(snapshot);
    const controller = new SecurityMetricsController({ lastHour } as never, {} as never, {} as never);

    await expect(controller.lastHour()).resolves.toBe(snapshot);
    expect(lastHour).toHaveBeenCalledTimes(1);
  });

  // Paket 5.4.2 (stavka 4): the export tile reads the same way - SuperAdmin only, no-store.
  it('answers the audit webhook status with Cache-Control: no-store', () => {
    const headers = Reflect.getMetadata(
      '__headers__',
      SecurityMetricsController.prototype.auditWebhook,
    ) as readonly { readonly name: string; readonly value: string }[];
    expect(headers).toEqual([{ name: 'Cache-Control', value: 'no-store' }]);
  });

  it('returns the audit webhook status from the status service unchanged', async () => {
    const status = {
      state: 'ok',
      pendingSince: null,
      pendingMinutes: null,
      sentTotal: '4',
      failedTotal: '0',
      droppedTotal: '0',
      lastSuccessAt: '2026-10-13T08:00:00.000Z',
      lastErrorCode: null,
      generatedAt: '2026-10-13T08:01:00.000Z',
    };
    const read = jest.fn().mockResolvedValue(status);
    const controller = new SecurityMetricsController({} as never, { read } as never, {} as never);

    await expect(controller.auditWebhook()).resolves.toBe(status);
    expect(read).toHaveBeenCalledTimes(1);
  });

  /*
    W2.24 (`BA-security-03`): the durable privileged trail has to be observable,
    otherwise "pending" is just a nicer word for lost. The route is the alarm:
    SuperAdmin only (class-level guard), no-store, counts and ages only.
  */
  it('answers the privileged-audit health with Cache-Control: no-store', () => {
    const headers = Reflect.getMetadata(
      '__headers__',
      SecurityMetricsController.prototype.privilegedAuditHealth,
    ) as readonly { readonly name: string; readonly value: string }[];
    expect(headers).toEqual([{ name: 'Cache-Control', value: 'no-store' }]);
  });

  it('returns the privileged-audit health unchanged and exposes no entry content', async () => {
    const health = {
      status: 'degraded',
      pending: 2,
      processing: 0,
      deadLetter: 1,
      oldestPendingAgeMs: 420_000,
      stale: true,
    };
    const privilegedAudit = { health: jest.fn().mockResolvedValue(health) };
    const controller = new SecurityMetricsController({} as never, {} as never, privilegedAudit as never);

    const answer = await controller.privilegedAuditHealth();
    expect(answer).toEqual(health);
    expect(Object.keys(answer).sort()).toEqual(
      ['deadLetter', 'oldestPendingAgeMs', 'pending', 'processing', 'stale', 'status'].sort(),
    );
  });
});
