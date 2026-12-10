import { PrivacyOutboxDispatcher } from './privacy-outbox.dispatcher';
import { privacyOutboxTopics } from './privacy-intent.service';

/**
 * W3.52 (`BA-privacy-09`): the dispatcher is the only writer of manual privacy
 * jobs. What has to hold: it drains every topic, the job id is derived from the
 * entity (so a redelivered intent cannot double-queue), and a topic that keeps
 * failing ends as a dead letter instead of disappearing.
 */
describe('PrivacyOutboxDispatcher (W3.52)', () => {
  const queue = { add: jest.fn(async () => undefined) };

  beforeEach(() => queue.add.mockClear());

  const build = (results: Record<string, string[]> = {}) => {
    const calls: string[] = [];
    const outbox = {
      dispatchOne: jest.fn(async (topic: string, handler: (delivery: unknown) => Promise<void>) => {
        calls.push(topic);
        const next = results[topic]?.shift() ?? 'idle';
        if (next === 'succeeded' || next === 'retry' || next === 'dead-letter') {
          const payload =
            topic === privacyOutboxTopics.exportBuild
              ? { kind: 'export', exportId: 'exp-1' }
              : topic === privacyOutboxTopics.erasure
                ? { kind: 'erasure', erasureId: 'er-1' }
                : { kind: 'retention', retentionRunId: 'run-1', mode: 'EXECUTE' };
          await handler({ id: 'msg', topic, dedupeKey: 'k', payload, attempts: 1, maxAttempts: 10, ownerToken: 't' });
        }
        return next;
      }),
    };
    const dispatcher = new PrivacyOutboxDispatcher(outbox as never, queue as never);
    return { dispatcher, outbox, calls };
  };

  it('delivers one job per topic with an entity-derived job id', async () => {
    const { dispatcher } = build({
      [privacyOutboxTopics.exportBuild]: ['succeeded'],
      [privacyOutboxTopics.erasure]: ['succeeded'],
      [privacyOutboxTopics.retentionRun]: ['succeeded'],
    });
    await dispatcher.drain();

    expect(queue.add).toHaveBeenCalledWith(
      'export-build',
      { exportId: 'exp-1' },
      expect.objectContaining({ jobId: 'export-build-exp-1', attempts: 1 }),
    );
    expect(queue.add).toHaveBeenCalledWith(
      'anonymize-user',
      { erasureId: 'er-1' },
      expect.objectContaining({ jobId: 'anonymize-user-er-1' }),
    );
    expect(queue.add).toHaveBeenCalledWith(
      'retention-run-now',
      { retentionRunId: 'run-1' },
      expect.objectContaining({ jobId: 'retention-run-now-run-1' }),
    );
  });

  it('drains every topic even when one of them is idle', async () => {
    const { dispatcher, outbox } = build();
    await dispatcher.drain();
    expect(outbox.dispatchOne).toHaveBeenCalledTimes(3);
  });

  it('stops after one idle round instead of spinning', async () => {
    const { dispatcher, outbox } = build();
    await dispatcher.drain();
    expect(outbox.dispatchOne.mock.calls.map((call) => call[0])).toEqual([
      privacyOutboxTopics.exportBuild,
      privacyOutboxTopics.erasure,
      privacyOutboxTopics.retentionRun,
    ]);
  });

  it('keeps retrying a failing topic until the outbox dead-letters it', async () => {
    const { dispatcher, outbox } = build({ [privacyOutboxTopics.exportBuild]: ['retry', 'dead-letter'] });
    await dispatcher.drain();
    // 'retry' and 'dead-letter' both mean "there was work"; the third round is idle
    // for every topic and ends the drain.
    expect(outbox.dispatchOne.mock.calls.filter((call) => call[0] === privacyOutboxTopics.exportBuild)).toHaveLength(3);
  });

  it('never turns a broken nudge into a failed request', async () => {
    const { dispatcher, outbox } = build();
    outbox.dispatchOne.mockRejectedValueOnce(new Error('redis down'));
    await expect(dispatcher.nudge()).resolves.toBeUndefined();
  });
});
