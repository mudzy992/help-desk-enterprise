import { EventEmitter } from 'node:events';
import { ApiLifecycleService, registerApiShutdownSignals } from './api-lifecycle.service';

describe('ApiLifecycleService', () => {
  it('starts unready and only marks ready after the listener is bound', () => {
    const lifecycle = new ApiLifecycleService();

    expect(lifecycle.getState()).toBe('starting');
    lifecycle.markReady();
    expect(lifecycle.getState()).toBe('ready');
  });

  it('does not let a late listen completion resurrect a draining instance', () => {
    const lifecycle = new ApiLifecycleService();
    lifecycle.beginDrain();

    lifecycle.markReady();

    expect(lifecycle.getState()).toBe('draining');
  });

  it('marks the instance draining for Nest shutdown and is idempotent', () => {
    const lifecycle = new ApiLifecycleService();
    lifecycle.markReady();

    lifecycle.beforeApplicationShutdown();
    lifecycle.beforeApplicationShutdown();

    expect(lifecycle.getState()).toBe('draining');
  });

  it('prepends SIGINT/SIGTERM drain signals ahead of Nest shutdown listeners', () => {
    const lifecycle = new ApiLifecycleService();
    lifecycle.markReady();
    const emitter = new EventEmitter();
    let stateWhenNestRuns: string | undefined;
    emitter.on('SIGTERM', () => {
      stateWhenNestRuns = lifecycle.getState();
    });

    registerApiShutdownSignals(lifecycle, emitter as unknown as NodeJS.Process);
    emitter.emit('SIGTERM');

    expect(stateWhenNestRuns).toBe('draining');
  });
});
