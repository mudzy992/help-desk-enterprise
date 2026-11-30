import { BulkPasswordResetResumeDispatcher } from './bulk-password-reset.resume-dispatcher';

/*
  W2.51 (`BA-security-07`): "a restart mid-operation continues the work".

  The request path drives a run as far as it can and then stops; what is left is durable state. This
  dispatcher is the only thing that turns that state back into work, so the specs pin the three
  properties that make it safe to run on every instance:

    * one pass is one bounded call into the service (no unbounded sweep, no queue to lose);
    * two passes never overlap — a slow pass must not stack a second one on top of it;
    * the timer is `unref`'d and cleared, so maintenance never keeps the process alive or leaks.
*/
describe('BulkPasswordResetResumeDispatcher', () => {
  afterEach(() => {
    jest.useRealTimers();
  });

  it('drives one bounded pass and reports how many operations it moved', async () => {
    const resumePending = jest.fn(async () => 2);
    const dispatcher = new BulkPasswordResetResumeDispatcher({ resumePending } as never);

    await expect(dispatcher.tick()).resolves.toBe(2);
    expect(resumePending).toHaveBeenCalledWith(5);
  });

  it('reports zero for an idle pass without calling the service twice', async () => {
    const resumePending = jest.fn(async () => 0);
    const dispatcher = new BulkPasswordResetResumeDispatcher({ resumePending } as never);

    await expect(dispatcher.tick()).resolves.toBe(0);
    expect(resumePending).toHaveBeenCalledTimes(1);
  });

  it('never runs two passes at once when the previous one is still working', async () => {
    let release = (): void => undefined;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const resumePending = jest.fn(async () => {
      await gate;
      return 1;
    });
    const dispatcher = new BulkPasswordResetResumeDispatcher({ resumePending } as never);

    const first = dispatcher.tick();
    // The second pass arrives while the first one holds the lock: it does no work at all.
    await expect(dispatcher.tick()).resolves.toBe(0);
    expect(resumePending).toHaveBeenCalledTimes(1);

    release();
    await expect(first).resolves.toBe(1);
  });

  it('releases the lock after a failed pass so the next tick can retry', async () => {
    const resumePending = jest
      .fn()
      .mockRejectedValueOnce(new Error('database unavailable'))
      .mockResolvedValueOnce(0);
    const dispatcher = new BulkPasswordResetResumeDispatcher({ resumePending } as never);

    await expect(dispatcher.tick()).rejects.toThrow('database unavailable');
    await expect(dispatcher.tick()).resolves.toBe(0);
    expect(resumePending).toHaveBeenCalledTimes(2);
  });

  it('schedules an unref\'d interval on init and clears it on destroy', () => {
    jest.useFakeTimers();
    const resumePending = jest.fn(async () => 0);
    const dispatcher = new BulkPasswordResetResumeDispatcher({ resumePending } as never);
    const unref = jest.fn();
    const setIntervalSpy = jest.spyOn(global, 'setInterval').mockImplementation(
      ((handler: () => void) => {
        // Keep the handler so the spec can prove the timer is what calls the pass.
        timerHandler = handler;
        return { unref, ref: jest.fn(), hasRef: () => false } as never;
      }) as never,
    );
    let timerHandler: (() => void) | null = null;
    const clearIntervalSpy = jest.spyOn(global, 'clearInterval');

    dispatcher.onModuleInit();
    expect(setIntervalSpy).toHaveBeenCalledWith(expect.any(Function), 60_000);
    // A maintenance timer must not keep the process alive on its own.
    expect(unref).toHaveBeenCalledTimes(1);

    timerHandler!();
    expect(resumePending).toHaveBeenCalledTimes(1);

    dispatcher.onModuleDestroy();
    expect(clearIntervalSpy).toHaveBeenCalledTimes(1);
    setIntervalSpy.mockRestore();
    clearIntervalSpy.mockRestore();
  });
});
