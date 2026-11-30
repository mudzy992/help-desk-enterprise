import { Injectable, Logger } from '@nestjs/common';
import type { OnModuleDestroy, OnModuleInit } from '@nestjs/common';
import { BulkPasswordResetService } from './bulk-password-reset.service';

/** How often the manifest is scanned for an operation whose worker stopped mid-flight. */
const resumeIntervalMs = 60_000;
/** Operations taken per tick; each one is finished target by target inside the same call. */
const resumeBatchSize = 5;

/*
  W2.51 (`BA-security-07`): the second half of "a restart mid-operation continues the work".

  The request path starts a run and drives it as far as it can. Everything after that is durable
  state, not memory: the run row stays `RUNNING`, every target carries its own status, attempt count
  and `nextAttemptAt`. This dispatcher therefore does not replay a queue — it periodically asks the
  service to finish whatever is still open, and the service's per-target claim makes that safe to do
  from every instance at once. No lease, no queue row, no "was the message delivered" question: the
  manifest is the store.
*/
@Injectable()
export class BulkPasswordResetResumeDispatcher implements OnModuleInit, OnModuleDestroy {
  private readonly logger = new Logger(BulkPasswordResetResumeDispatcher.name);
  private timer?: ReturnType<typeof setInterval>;
  private running = false;

  constructor(private readonly bulkPasswordReset: BulkPasswordResetService) {}

  onModuleInit(): void {
    this.timer = setInterval(() => {
      void this.tick().catch((error: unknown) => {
        this.logger.warn(
          `bulk_password_reset_resume_failed reason=${error instanceof Error ? error.name : 'unknown'}`,
        );
      });
    }, resumeIntervalMs);
    // A maintenance timer must never keep the process alive on its own.
    this.timer.unref?.();
  }

  onModuleDestroy(): void {
    if (this.timer !== undefined) clearInterval(this.timer);
  }

  /** One pass; tests call it directly instead of waiting for the timer. */
  async tick(): Promise<number> {
    if (this.running) return 0;
    this.running = true;
    try {
      const resumed = await this.bulkPasswordReset.resumePending(resumeBatchSize);
      if (resumed > 0) {
        this.logger.log(`bulk_password_reset_resumed operations=${resumed}`);
      }
      return resumed;
    } finally {
      this.running = false;
    }
  }
}
