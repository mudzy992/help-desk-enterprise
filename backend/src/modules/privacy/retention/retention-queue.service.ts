import { Injectable } from '@nestjs/common';
import { PrivacyConfigurationLoader } from '../privacy-configuration.loader';
import { privacyErrorCodes, type RetentionCategory } from '../privacy.constants';
import { PrivacyError } from '../privacy.error';
import { PrivacyIntentService } from '../outbox/privacy-intent.service';
import { PrismaService } from '../../../common/prisma/prisma.service';
import type { RetentionMode } from './retention.service';

export type RetentionRequestView = {
  readonly queued: true;
  /** W3.52 (`BA-privacy-09`): the row the operator can watch until a worker takes it. */
  readonly status: 'QUEUED';
  readonly runId: string;
  readonly category: RetentionCategory;
  readonly mode: RetentionMode;
};

/**
 * W3.52 (`BA-privacy-09`): a manual retention request used to be **only** a queue
 * write. If the process died between "the admin clicked" and "Redis accepted the
 * job", nothing anywhere said a request had been made — no row, no audit, no way
 * for the operator to see that their click did nothing.
 *
 * Now the request is a `QUEUED` `RetentionRun` plus an outbox intent, committed in
 * one transaction. The row is the durable record and the operator-visible status;
 * the outbox is what eventually becomes a job. A second click while the first is
 * still queued returns the same row instead of queueing the category twice.
 */
@Injectable()
export class RetentionQueueService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly configurationLoader: PrivacyConfigurationLoader,
    private readonly intents: PrivacyIntentService,
  ) {}

  async enqueue(
    category: RetentionCategory,
    mode: RetentionMode,
    actor: { readonly principal: { readonly subjectId: string } },
  ): Promise<RetentionRequestView> {
    const configuration = await this.configurationLoader.load();
    const days = configuration.retentionDays[category] ?? 0;
    if (!Number.isFinite(days) || days <= 0) {
      throw new PrivacyError(privacyErrorCodes.retentionDisabled, { category });
    }
    const runId = await this.prisma.$transaction(async (transaction) => {
      const pending = await transaction.retentionRun.findFirst({
        where: { category, mode, status: 'QUEUED' },
        orderBy: { startedAt: 'desc' },
        select: { id: true },
      });
      if (pending !== null) return pending.id;
      const created = await transaction.retentionRun.create({
        data: {
          category,
          mode,
          status: 'QUEUED',
          configDays: days,
          triggeredByUserId: actor.principal.subjectId,
        },
        select: { id: true },
      });
      await this.intents.retentionRun(transaction as never, created.id, mode);
      return created.id;
    });
    return { queued: true, status: 'QUEUED', runId, category, mode };
  }
}
