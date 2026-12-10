import { Injectable } from '@nestjs/common';
import type { Prisma } from '../../../generated/prisma/client';
import { TransactionalOutboxService } from '../../../common/outbox/transactional-outbox.service';

/**
 * W3.52 (`BA-privacy-09`): every manual privacy request becomes a **durable
 * intent** in the same transaction that commits the domain row. The queue is no
 * longer the record of a request — it is only the delivery mechanism, and losing
 * a job (a crash between COMMIT and `queue.add`, a Redis restart, a producer that
 * died before it got to enqueue) can no longer lose the request.
 *
 * The topics are stable strings: the dispatcher maps each one to a BullMQ job,
 * and an operator can see the intent in `OutboxMessage` long before the queue
 * knows about it.
 */
export const privacyOutboxTopics = {
  exportBuild: 'privacy.export.build',
  erasure: 'privacy.erasure.execute',
  retentionRun: 'privacy.retention.run',
} as const;

export type PrivacyOutboxTopic = (typeof privacyOutboxTopics)[keyof typeof privacyOutboxTopics];

export type PrivacyIntentPayload =
  | { readonly kind: 'export'; readonly exportId: string }
  | { readonly kind: 'erasure'; readonly erasureId: string }
  | { readonly kind: 'retention'; readonly retentionRunId: string; readonly mode: 'DRY_RUN' | 'EXECUTE' };

/**
 * The dedupe key is the id of the thing that has to happen, so a retried request
 * (a double click, a client retry after a timeout) collapses into the intent that
 * already exists instead of queueing the same work twice.
 */
@Injectable()
export class PrivacyIntentService {
  constructor(private readonly outbox: TransactionalOutboxService) {}

  async exportBuild(transaction: Prisma.TransactionClient, exportId: string): Promise<void> {
    await this.outbox.enqueue(transaction, {
      topic: privacyOutboxTopics.exportBuild,
      dedupeKey: `export:${exportId}`,
      payload: { kind: 'export', exportId },
    });
  }

  async erasure(transaction: Prisma.TransactionClient, erasureId: string): Promise<void> {
    await this.outbox.enqueue(transaction, {
      topic: privacyOutboxTopics.erasure,
      dedupeKey: `erasure:${erasureId}`,
      payload: { kind: 'erasure', erasureId },
    });
  }

  async retentionRun(
    transaction: Prisma.TransactionClient,
    retentionRunId: string,
    mode: 'DRY_RUN' | 'EXECUTE',
  ): Promise<void> {
    await this.outbox.enqueue(transaction, {
      topic: privacyOutboxTopics.retentionRun,
      dedupeKey: `retention:${retentionRunId}`,
      payload: { kind: 'retention', retentionRunId, mode },
    });
  }
}

/** Read one delivery's payload; a malformed row is a defect, never a silent skip. */
export function readPrivacyIntentPayload(
  topic: PrivacyOutboxTopic,
  payload: unknown,
): PrivacyIntentPayload {
  const record = typeof payload === 'object' && payload !== null ? (payload as Record<string, unknown>) : {};
  const id = (key: 'exportId' | 'erasureId' | 'retentionRunId'): string => {
    const value = record[key];
    if (typeof value !== 'string' || value.length === 0) {
      throw new Error(`privacy outbox payload for ${topic} has no ${key}`);
    }
    return value;
  };
  switch (topic) {
    case privacyOutboxTopics.exportBuild:
      return { kind: 'export', exportId: id('exportId') };
    case privacyOutboxTopics.erasure:
      return { kind: 'erasure', erasureId: id('erasureId') };
    case privacyOutboxTopics.retentionRun: {
      const mode = record.mode;
      if (mode !== 'DRY_RUN' && mode !== 'EXECUTE') {
        throw new Error(`privacy outbox payload for ${topic} has no valid mode`);
      }
      return { kind: 'retention', retentionRunId: id('retentionRunId'), mode };
    }
  }
}
