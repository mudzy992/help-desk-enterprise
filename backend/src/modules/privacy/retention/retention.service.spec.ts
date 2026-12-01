import { RetentionService } from './retention.service';
import type { PrivacyConfiguration } from '../privacy-configuration.loader';

/**
 * W2.57b — the nightly sweep's per-night budget must be measured in real elapsed
 * time, not as `injected now + N minutes`.
 *
 * `sweepNightly(now)` is called with an explicit instant by tests and by any
 * caller that asks about a specific night, while the category loop compares
 * against the wall clock. When the deadline was derived from the injected
 * instant, a sweep asked about a night that is already in the past returned
 * `[]` on the first iteration — silently doing nothing, exactly like a sweep
 * that had spent its budget. The integration suite caught it only when the real
 * clock passed the date the test hardcodes (`2026-12-01T02:15Z`), which is why it
 * appeared as an unrelated red job.
 *
 * The test below does not need a database: it observes whether the loop *ran* by
 * counting the category locks the service tries to take. The redis fake refuses
 * every category lock (as a concurrent worker would), so each category throws
 * `alreadyRunning` and the sweep continues to the next one.
 */
describe('RetentionService.sweepNightly — budget clock', () => {
  const configuration: PrivacyConfiguration = {
    enabled: true,
    runAtLocalTime: '02:30',
    maxMinutesPerNight: 30,
    timeZone: 'Europe/Sarajevo',
    retentionDays: {
      attachments: 90,
      ticketContent: 180,
      problemContent: 180,
      audit: 365,
      sessions: 90,
      emailDeliveries: 180,
      requestRegister: 365,
    },
  } as unknown as PrivacyConfiguration;

  const buildService = (attempts: string[]) => {
    const prisma = {
      retentionRun: { deleteMany: async () => ({ count: 0 }) },
    };
    const redis = {
      set: async (key: string) => {
        attempts.push(key);
        return key.startsWith('privacy:retention:night:') ? 'OK' : null;
      },
      del: async () => 0,
    };
    const storage = {};
    const loader = { load: async () => configuration };
    return new RetentionService(
      prisma as never,
      loader as never,
      storage as never,
      redis as never,
    );
  };

  it('runs the night it was asked about, even when that instant is long past', async () => {
    const attempts: string[] = [];
    const service = buildService(attempts);
    // 02:45 Sarajevo in winter = 01:45 UTC, inside the window that starts at 02:30.
    const pastNight = new Date('2020-01-15T01:45:00Z');

    await service.sweepNightly(pastNight);

    expect(attempts[0]).toBe('privacy:retention:night:2020-01-15');
    const categoryLocks = attempts.filter((key) => key.startsWith('privacy:retention:lock:'));
    expect(categoryLocks).toEqual([
      'privacy:retention:lock:sessions',
      'privacy:retention:lock:emailDeliveries',
      'privacy:retention:lock:requestRegister',
      'privacy:retention:lock:attachments',
      'privacy:retention:lock:ticketContent',
      'privacy:retention:lock:problemContent',
      'privacy:retention:lock:audit',
    ]);
  });

  it('still refuses the night when the same night was already claimed', async () => {
    const attempts: string[] = [];
    const redis = {
      set: async (key: string) => {
        attempts.push(key);
        return null;
      },
      del: async () => 0,
    };
    const service = new RetentionService(
      { retentionRun: { deleteMany: async () => ({ count: 0 }) } } as never,
      { load: async () => configuration } as never,
      {} as never,
      redis as never,
    );
    await expect(
      service.sweepNightly(new Date('2020-01-15T01:45:00Z')),
    ).resolves.toEqual([]);
    expect(attempts).toEqual(['privacy:retention:night:2020-01-15']);
  });
});
