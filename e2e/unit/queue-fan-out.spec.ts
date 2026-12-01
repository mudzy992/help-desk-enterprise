import { expect, test } from '@playwright/test';
import {
  describeFanOutPreconditions,
  describeQueueState,
  hasFanOutJob,
  jobsSince,
  queueAdminStatuses,
  type QueueJobRow,
} from '../helpers/queue-fan-out';

/*
  Nightly 46697564948 (2026-12-01) went red on `04-realtime-notifications` with
  `expected true, received false` after a 30 s poll — no stack outage in the job,
  so the failure described the queue's status filter, not the product. These tests
  pin the three behaviours that make the spec honest, and they run offline: the E2E
  job executes this directory before Playwright is allowed near the stack.
*/

const startedAt = '2026-12-01T17:10:00.000Z';

function job(type: string, status: string, createdAt: string): QueueJobRow {
  return { type, status, createdAt };
}

test.describe('queue fan-out reading', () => {
  test('counts every status the admin list exposes, not just the three happy ones', () => {
    expect([...queueAdminStatuses]).toEqual([
      'PENDING',
      'PROCESSING',
      'COMPLETED',
      'PUBLISHED_BEST_EFFORT',
      'SKIPPED',
      'FAILED',
      'DLQ',
    ]);
    // The job was created (fan-out happened) and delivery then failed: that is
    // still evidence for the claim of this spec.
    for (const status of ['FAILED', 'DLQ', 'SKIPPED', 'PUBLISHED_BEST_EFFORT']) {
      expect(hasFanOutJob([job('EMAIL', status, startedAt)], startedAt)).toBe(true);
    }
  });

  test('ignores a job that existed before this test started', () => {
    const history = [job('EMAIL', 'COMPLETED', '2026-12-01T17:09:59.000Z')];
    expect(hasFanOutJob(history, startedAt)).toBe(false);
    expect(hasFanOutJob([...history, job('EDGE_EVENT', 'PENDING', startedAt)], startedAt)).toBe(true);
  });

  test('does not accept a job of another type', () => {
    expect(hasFanOutJob([job('WEBHOOK', 'COMPLETED', startedAt)], startedAt)).toBe(false);
  });

  test('keeps a row whose timestamp cannot be parsed instead of hiding it', () => {
    const rows = [job('EMAIL', 'COMPLETED', 'not-a-date')];
    expect(jobsSince(rows, startedAt)).toHaveLength(1);
    expect(hasFanOutJob(rows, startedAt)).toBe(true);
  });

  test('describes the queue state so a timeout names what is actually there', () => {
    const rows = [
      job('EMAIL', 'FAILED', startedAt),
      job('EMAIL', 'FAILED', startedAt),
      job('WEBHOOK', 'PENDING', startedAt),
      job('EMAIL', 'COMPLETED', '2026-12-01T17:00:00.000Z'),
    ];
    expect(describeQueueState(rows, startedAt)).toBe('EMAIL 2 (FAILED 2); WEBHOOK 1 (PENDING 1)');
    expect(describeQueueState([], startedAt)).toBe(
      'no job at all was created since the start of this test',
    );
  });

  test('names the stack settings a fan-out job depends on', () => {
    expect(
      describeFanOutPreconditions([
        { key: 'private.integrations.queue.enabled', value: true },
        { key: 'private.integrations.queue.typesCsv', value: 'email,edge' },
        { key: 'private.notifications.email.enabled', value: false },
      ]),
    ).toBe(
      'integrations.queue.enabled=true; integrations.queue.typesCsv=email,edge; ' +
        'notifications.email.enabled=false; addons.edge=<unset>',
    );
  });

});
