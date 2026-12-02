import type { PrismaService } from '../../../common/prisma/prisma.service';
import type { ErasureStepKey, ErasureStepRecord, ErasureStepStore } from './erasure-manifest';

/**
 * W3.13 (`BA-privacy-02`): the `PrivacyErasureStep` rows behind the saga.
 *
 * Every write is an upsert keyed by `(erasureId, stepKey)`, so a resumed run
 * overwrites the phase it is replaying instead of appending a second history for
 * the same phase. `attempts` counts how many times the phase has been started —
 * the counter is what makes a repeatedly failing phase visible without reading
 * logs.
 */
export class ErasureStepJournal implements ErasureStepStore {
  constructor(private readonly prisma: PrismaService) {}

  async load(erasureId: string): Promise<readonly ErasureStepRecord[]> {
    const rows = await this.prisma.privacyErasureStep.findMany({
      where: { erasureId },
      select: { stepKey: true, status: true, attempts: true, detail: true, error: true },
      orderBy: { startedAt: 'asc' },
    });
    return rows;
  }

  async markRunning(erasureId: string, stepKey: ErasureStepKey): Promise<void> {
    await this.prisma.privacyErasureStep.upsert({
      where: { erasureId_stepKey: { erasureId, stepKey } },
      create: { erasureId, stepKey, status: 'RUNNING', attempts: 1 },
      update: { status: 'RUNNING', attempts: { increment: 1 }, error: null, finishedAt: null },
    });
  }

  async markCompleted(erasureId: string, stepKey: ErasureStepKey, detail: unknown): Promise<void> {
    await this.prisma.privacyErasureStep.update({
      where: { erasureId_stepKey: { erasureId, stepKey } },
      data: {
        status: 'COMPLETED',
        detail: (detail ?? {}) as never,
        error: null,
        finishedAt: new Date(),
      },
    });
  }

  async markFailed(erasureId: string, stepKey: ErasureStepKey, error: string): Promise<void> {
    await this.prisma.privacyErasureStep.upsert({
      where: { erasureId_stepKey: { erasureId, stepKey } },
      create: {
        erasureId,
        stepKey,
        status: 'FAILED',
        attempts: 1,
        error: error.slice(0, 1000),
        finishedAt: new Date(),
      },
      update: {
        status: 'FAILED',
        error: error.slice(0, 1000),
        finishedAt: new Date(),
      },
    });
  }
}
