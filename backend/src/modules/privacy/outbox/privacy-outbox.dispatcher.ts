import { InjectQueue } from '@nestjs/bullmq';
import { Injectable, Logger, OnApplicationShutdown, OnModuleInit } from '@nestjs/common';
import { Queue } from 'bullmq';
import {
  TransactionalOutboxService,
  type OutboxDelivery,
} from '../../../common/outbox/transactional-outbox.service';
import { privacyJobs, privacyQueueName } from '../privacy.constants';
import {
  privacyOutboxTopics,
  readPrivacyIntentPayload,
  type PrivacyOutboxTopic,
} from './privacy-intent.service';

/** Every two seconds: a request waits at most one interval before a worker sees it. */
const drainIntervalMs = 2_000;
const maxDispatchPerTick = 25;
/** A request that has not been delivered for an hour is a dead letter, not a queue. */
export const privacyStaleIntentMs = 60 * 60 * 1000;

function errorText(error: unknown): string {
  return (error instanceof Error ? error.message : String(error)).slice(0, 200);
}

/**
 * W3.52 (`BA-privacy-09`): turns durable intents into BullMQ jobs.
 *
 * The dispatcher is the **only** place that writes to the queue for manual
 * privacy work. It runs in the API (so a request is picked up immediately) and in
 * the worker (so a request whose API process died is still delivered), and every
 * job id is derived from the entity — a redelivered intent cannot double-queue.
 *
 * A delivery that throws stays in the outbox and is retried with the outbox's own
 * backoff; after `maxAttempts` the row is dead-lettered with the error, which is
 * the operator-visible record that a request never reached a worker.
 */
@Injectable()
export class PrivacyOutboxDispatcher implements OnModuleInit, OnApplicationShutdown {
  private readonly logger = new Logger(PrivacyOutboxDispatcher.name);
  private timer?: ReturnType<typeof setInterval>;
  private draining = false;

  constructor(
    private readonly outbox: TransactionalOutboxService,
    @InjectQueue(privacyQueueName) private readonly queue: Queue,
  ) {}

  onModuleInit(): void {
    this.timer = setInterval(() => {
      void this.drain().catch((error: unknown) => {
        this.logger.warn(`privacy_outbox_drain_failed reason=${errorText(error)}`);
      });
    }, drainIntervalMs);
    this.timer.unref?.();
    void this.drain().catch((error: unknown) => {
      this.logger.warn(`privacy_outbox_drain_failed reason=${errorText(error)}`);
    });
  }

  onApplicationShutdown(): void {
    if (this.timer !== undefined) clearInterval(this.timer);
  }

  /**
   * Called by the API right after a request commits: it does not replace the
   * outbox, it only removes the up-to-two-second wait for the common case. A
   * failure here is logged and left to the interval — the request is already
   * durable.
   */
  async nudge(): Promise<void> {
    try {
      await this.drain();
    } catch (error) {
      this.logger.warn(`privacy_outbox_nudge_failed reason=${errorText(error)}`);
    }
  }

  async drain(): Promise<void> {
    if (this.draining) return;
    this.draining = true;
    try {
      for (let index = 0; index < maxDispatchPerTick; index += 1) {
        let delivered = false;
        for (const topic of Object.values(privacyOutboxTopics)) {
          const result = await this.outbox.dispatchOne(topic, (delivery) => this.deliver(topic, delivery));
          if (result !== 'idle') delivered = true;
          if (result === 'dead-letter') {
            // The row keeps the key and the error; the log is the nudge for an operator.
            this.logger.error(`privacy_intent_dead_letter topic=${topic} see=OutboxMessage`);
          }
        }
        if (!delivered) return;
      }
    } finally {
      this.draining = false;
    }
  }

  private async deliver(topic: PrivacyOutboxTopic, delivery: OutboxDelivery): Promise<void> {
    const payload = readPrivacyIntentPayload(topic, delivery.payload);
    switch (payload.kind) {
      case 'export':
        await this.add(privacyJobs.exportBuild, { exportId: payload.exportId }, payload.exportId);
        return;
      case 'erasure':
        await this.add(privacyJobs.anonymize, { erasureId: payload.erasureId }, payload.erasureId);
        return;
      case 'retention': {
        const name = payload.mode === 'DRY_RUN' ? privacyJobs.retentionDryRun : privacyJobs.retentionRunNow;
        await this.add(name, { retentionRunId: payload.retentionRunId }, payload.retentionRunId);
        return;
      }
    }
  }

  private async add(name: string, data: Record<string, string>, entityId: string): Promise<void> {
    await this.queue.add(name, data, {
      // Derived from the entity, so a replay of the same intent is a no-op.
      jobId: `${name}-${entityId}`,
      attempts: 1,
      removeOnComplete: true,
      removeOnFail: { count: 20 },
    });
  }
}
