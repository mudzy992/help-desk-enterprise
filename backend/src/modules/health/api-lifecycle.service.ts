import { Injectable, type BeforeApplicationShutdown } from '@nestjs/common';
import type { ApiLifecycleState } from './health-probes';

const apiShutdownSignals: readonly NodeJS.Signals[] = ['SIGINT', 'SIGTERM'];

type ShutdownSignalRegistrar = Pick<NodeJS.Process, 'prependOnceListener'>;

/**
 * Per-process API lifecycle state used by readiness. The listener is not ready
 * until `main.ts` has completed `listen()`, and it becomes unready as soon as a
 * shutdown signal arrives, before Nest starts tearing modules down.
 */
@Injectable()
export class ApiLifecycleService implements BeforeApplicationShutdown {
  private state: ApiLifecycleState = 'starting';

  getState(): ApiLifecycleState {
    return this.state;
  }

  markReady(): void {
    // A late listen callback must never resurrect an instance already draining.
    if (this.state === 'starting') this.state = 'ready';
  }

  beginDrain(): void {
    this.state = 'draining';
  }

  beforeApplicationShutdown(): void {
    // Also cover programmatic `app.close()` paths that do not start with a signal.
    this.beginDrain();
  }
}

/** Register before `enableShutdownHooks()` so readiness flips before Nest teardown. */
export function registerApiShutdownSignals(
  lifecycle: Pick<ApiLifecycleService, 'beginDrain'>,
  registrar: ShutdownSignalRegistrar = process,
): void {
  for (const signal of apiShutdownSignals) {
    registrar.prependOnceListener(signal, () => lifecycle.beginDrain());
  }
}
