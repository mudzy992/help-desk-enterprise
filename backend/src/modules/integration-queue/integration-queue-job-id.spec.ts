import { IntegrationJobStatus } from '../../generated/prisma/enums';
import {
  failedIntegrationQueueJobId,
  integrationQueueJobIdFor,
  isAcceptedByBullMqAsJobId,
  pendingIntegrationQueueJobId,
} from './integration-queue-job-id';

/**
 * W2.58b — the retry paths used `${id}:${attempts}` as the BullMQ job id, which
 * BullMQ refuses (`Custom Id cannot contain :`). Both the failure handler and
 * the dispatch reconciler threw before the job reached Redis, so a FAILED
 * integration job was never retried and every sweep logged a warning for it.
 */
describe('integration queue job ids', () => {
  it('never produces an id BullMQ refuses', () => {
    const ids = [
      pendingIntegrationQueueJobId('cmwuthutw005401pixu6r3nuh'),
      failedIntegrationQueueJobId('cmwuthutw005401pixu6r3nuh', 1),
      failedIntegrationQueueJobId('cmwuthutw005401pixu6r3nuh', 9),
      failedIntegrationQueueJobId('123', 2),
      integrationQueueJobIdFor({
        id: 'cmwuthutw005401pixu6r3nuh',
        attempts: 3,
        status: IntegrationJobStatus.FAILED,
      }),
    ];
    for (const id of ids) {
      expect([id, isAcceptedByBullMqAsJobId(id)]).toEqual([id, true]);
    }
  });

  it('keeps one stable id per logical attempt and a fresh one for the next', () => {
    const first = failedIntegrationQueueJobId('job-1', 2);
    expect(failedIntegrationQueueJobId('job-1', 2)).toBe(first);
    expect(failedIntegrationQueueJobId('job-1', 3)).not.toBe(first);
    expect(failedIntegrationQueueJobId('job-2', 2)).not.toBe(first);
  });

  it('dispatches a pending row under its own id', () => {
    expect(
      integrationQueueJobIdFor({
        id: 'job-1',
        attempts: 4,
        status: IntegrationJobStatus.PENDING,
      }),
    ).toBe('job-1');
    expect(
      integrationQueueJobIdFor({
        id: 'job-1',
        attempts: 4,
        status: IntegrationJobStatus.FAILED,
      }),
    ).toBe('job-1-r4');
  });

  it('matches the rule BullMQ applies (no colon, not an integer, not empty)', () => {
    expect(isAcceptedByBullMqAsJobId('job-1-r2')).toBe(true);
    expect(isAcceptedByBullMqAsJobId('job-1:2')).toBe(false);
    expect(isAcceptedByBullMqAsJobId('42')).toBe(false);
    expect(isAcceptedByBullMqAsJobId('')).toBe(false);
  });
});
