import {
  erasureStepKeys,
  mergeStepDetails,
  planErasureSteps,
  resolveErasureOutcome,
  runErasureSaga,
  type ErasureStepKey,
  type ErasureStepRecord,
  type ErasureStepStore,
} from './erasure-manifest';

/*
  W3.13 (`BA-privacy-02`): "crash poslije svake faze nastavlja do istog kompletnog
  rezultata bez dodatnog gubitka."

  The old run was one `try` around the whole inventory: a failure after several
  destructive phases wrote `FAILED`, a status that claims nothing was erased, and
  the retry re-ran everything and reported whatever the second pass happened to
  count. These tests pin the replacement — a durable per-phase manifest, a resume
  that skips the closed phases, and an outcome that distinguishes "done", "partly
  done, this phase is owed" and "nothing was done".
*/

/** An in-memory store with the same contract as `PrivacyErasureStep`. */
class MemoryStore implements ErasureStepStore {
  readonly rows = new Map<string, ErasureStepRecord>();

  async load(): Promise<readonly ErasureStepRecord[]> {
    return [...this.rows.values()];
  }

  async markRunning(_erasureId: string, stepKey: ErasureStepKey): Promise<void> {
    const existing = this.rows.get(stepKey);
    this.rows.set(stepKey, {
      stepKey,
      status: 'RUNNING',
      attempts: (existing?.attempts ?? 0) + 1,
      detail: existing?.detail,
      error: null,
    });
  }

  async markCompleted(_erasureId: string, stepKey: ErasureStepKey, detail: unknown): Promise<void> {
    const existing = this.rows.get(stepKey);
    this.rows.set(stepKey, {
      stepKey,
      status: 'COMPLETED',
      attempts: existing?.attempts ?? 1,
      detail,
      error: null,
    });
  }

  async markFailed(_erasureId: string, stepKey: ErasureStepKey, error: string): Promise<void> {
    const existing = this.rows.get(stepKey);
    this.rows.set(stepKey, {
      stepKey,
      status: 'FAILED',
      attempts: existing?.attempts ?? 1,
      detail: existing?.detail,
      error,
    });
  }
}

type Runs = Record<string, number>;

function handlers(runs: Runs, overrides: Partial<Record<ErasureStepKey, () => Promise<unknown>>> = {}) {
  return Object.fromEntries(
    erasureStepKeys.map((key) => [
      key,
      overrides[key] ??
        (async () => {
          runs[key] = (runs[key] ?? 0) + 1;
          return { step: key };
        }),
    ]),
  ) as Record<ErasureStepKey, () => Promise<unknown>>;
}

describe('erasure manifest (W3.13)', () => {
  it('runs every phase in order and reports COMPLETED only when all of them closed', async () => {
    const store = new MemoryStore();
    const runs: Runs = {};
    const result = await runErasureSaga({
      store,
      erasureId: 'e1',
      handlers: handlers(runs),
    });

    expect(result.outcome).toEqual({ status: 'COMPLETED', failedStep: null });
    expect(result.executed).toEqual([...erasureStepKeys]);
    expect(Object.keys(runs)).toEqual([...erasureStepKeys]);
    // `reconcile` is the last word: a manifest that skips it may not claim success.
    expect(result.executed.at(-1)).toBe('reconcile');
  });

  it.each(erasureStepKeys)(
    'a crash after the %s phase resumes at the next one and still reaches the same result',
    async (crashed) => {
      // First process: dies right after `crashed` closed (its handler throws).
      const store = new MemoryStore();
      const firstRuns: Runs = {};
      const first = await runErasureSaga({
        store,
        erasureId: 'e1',
        handlers: handlers(firstRuns, {
          [crashed]: async () => {
            throw new Error(`crash-after:${crashed}`);
          },
        }),
      });
      const index = erasureStepKeys.indexOf(crashed);
      if (index === 0) {
        // Nothing closed before the first phase: that is the old `FAILED`, honestly.
        expect(first.outcome.status).toBe('FAILED');
      } else {
        expect(first.outcome.status).toBe('PARTIAL');
        expect(first.outcome.failedStep).toBe(crashed);
      }

      // Second process: the same manifest, all handlers healthy.
      const secondRuns: Runs = {};
      const second = await runErasureSaga({
        store,
        erasureId: 'e1',
        handlers: handlers(secondRuns),
      });

      expect(second.outcome).toEqual({ status: 'COMPLETED', failedStep: null });
      // Closed phases are not repeated; the failed one and everything after it run.
      for (const closed of erasureStepKeys.slice(0, index)) {
        expect(secondRuns[closed]).toBeUndefined();
      }
      expect(secondRuns[crashed]).toBe(1);
      expect(second.executed).toEqual(erasureStepKeys.slice(index));
    },
  );

  it('stops at the first failure, so finalize never runs after a failed phase', async () => {
    const store = new MemoryStore();
    const runs: Runs = {};
    const result = await runErasureSaga({
      store,
      erasureId: 'e1',
      handlers: handlers(runs, {
        content: async () => {
          throw new Error('content blew up');
        },
      }),
    });

    expect(result.outcome).toEqual({
      status: 'PARTIAL',
      failedStep: 'content',
      completed: ['guard'],
    });
    expect(runs.finalize).toBeUndefined();
    expect(result.error).toBe('content blew up');
  });

  it('keeps the phase that was interrupted while RUNNING in the plan', async () => {
    // The process died between `markRunning` and the outcome write.
    const store = new MemoryStore();
    await store.markRunning('e1', 'guard');
    await store.markCompleted('e1', 'guard', { scrubTickets: 3 });
    await store.markRunning('e1', 'content');

    const plan = planErasureSteps(await store.load());
    expect(plan.completed).toEqual(['guard']);
    expect(plan.toRun).toEqual([...erasureStepKeys.slice(1)]);
  });

  it('names the phase that is owed so the record cannot claim "nothing happened"', () => {
    const steps: ErasureStepRecord[] = [
      { stepKey: 'guard', status: 'COMPLETED', attempts: 1 },
      { stepKey: 'content', status: 'COMPLETED', attempts: 1 },
      { stepKey: 'audit', status: 'FAILED', attempts: 2, error: 'audit down' },
    ];
    expect(resolveErasureOutcome(steps)).toEqual({
      status: 'PARTIAL',
      failedStep: 'audit',
      completed: ['guard', 'content'],
    });
    expect(resolveErasureOutcome([{ stepKey: 'guard', status: 'FAILED', attempts: 1 }])).toEqual({
      status: 'FAILED',
      failedStep: 'guard',
      completed: [],
    });
  });

  it('carries the numbers a skipped phase produced into the next one', async () => {
    const store = new MemoryStore();
    await store.markCompleted('e1', 'content', { counts: { messages: 4 }, pausedScheduleIds: ['s1'] });

    const result = await runErasureSaga({
      store,
      erasureId: 'e1',
      handlers: handlers({}, {}),
    });
    // The saga did not re-run `content`, yet its detail is still readable.
    expect(mergeStepDetails(await store.load(), 'content')).toEqual({
      counts: { messages: 4 },
      pausedScheduleIds: ['s1'],
    });
    expect(result.details.content).toEqual({ counts: { messages: 4 }, pausedScheduleIds: ['s1'] });
  });

  it('records a phase with no handler instead of silently skipping it', async () => {
    const store = new MemoryStore();
    const result = await runErasureSaga({
      store,
      erasureId: 'e1',
      handlers: { guard: async () => ({}) },
    });
    // `guard` closed, so the honest status is "partly done", and the record names
    // the phase that owes a retry instead of pretending the run was complete.
    expect(result.outcome.status).toBe('PARTIAL');
    expect(result.outcome.failedStep).toBe('content');
    expect(result.error).toBe('missing_handler:content');
  });
});
