import { PrivacyIntentService, privacyOutboxTopics, readPrivacyIntentPayload } from './privacy-intent.service';

describe('privacy intents (W3.52, BA-privacy-09)', () => {
  const enqueue = jest.fn(async () => ({ id: 'msg-1', created: true }));
  const intents = new PrivacyIntentService({ enqueue } as never);
  const transaction = { marker: 'tx' } as never;

  beforeEach(() => enqueue.mockClear());

  it('writes the export intent under the same transaction as the row', async () => {
    await intents.exportBuild(transaction, 'exp-1');
    expect(enqueue).toHaveBeenCalledWith(transaction, {
      topic: privacyOutboxTopics.exportBuild,
      dedupeKey: 'export:exp-1',
      payload: { kind: 'export', exportId: 'exp-1' },
    });
  });

  it('keys every intent by the entity it must act on', async () => {
    await intents.erasure(transaction, 'er-1');
    expect(enqueue).toHaveBeenLastCalledWith(
      transaction,
      expect.objectContaining({ topic: privacyOutboxTopics.erasure, dedupeKey: 'erasure:er-1' }),
    );
    await intents.retentionRun(transaction, 'run-1', 'DRY_RUN');
    expect(enqueue).toHaveBeenLastCalledWith(
      transaction,
      expect.objectContaining({
        topic: privacyOutboxTopics.retentionRun,
        dedupeKey: 'retention:run-1',
        payload: { kind: 'retention', retentionRunId: 'run-1', mode: 'DRY_RUN' },
      }),
    );
  });

  it('reads a valid payload back for every topic', () => {
    expect(readPrivacyIntentPayload(privacyOutboxTopics.exportBuild, { exportId: 'exp-1' })).toEqual({
      kind: 'export',
      exportId: 'exp-1',
    });
    expect(readPrivacyIntentPayload(privacyOutboxTopics.erasure, { erasureId: 'er-1' })).toEqual({
      kind: 'erasure',
      erasureId: 'er-1',
    });
    expect(
      readPrivacyIntentPayload(privacyOutboxTopics.retentionRun, { retentionRunId: 'run-1', mode: 'EXECUTE' }),
    ).toEqual({ kind: 'retention', retentionRunId: 'run-1', mode: 'EXECUTE' });
  });

  it('refuses a payload without its id or with an unknown retention mode', () => {
    expect(() => readPrivacyIntentPayload(privacyOutboxTopics.exportBuild, {})).toThrow(/exportId/);
    expect(() => readPrivacyIntentPayload(privacyOutboxTopics.erasure, { erasureId: '' })).toThrow(/erasureId/);
    expect(() =>
      readPrivacyIntentPayload(privacyOutboxTopics.retentionRun, { retentionRunId: 'run-1', mode: 'MAYBE' }),
    ).toThrow(/mode/);
  });
});
