import { RetentionQueueService } from './retention-queue.service';
import { PrivacyError } from '../privacy.error';

/**
 * W3.52 (`BA-privacy-09`): a manual retention request used to be a bare
 * `queue.add` — click, crash, no trace. These tests pin the replacement: one
 * `QUEUED` row plus one intent, committed together, and a second click that
 * returns the same row instead of queueing the category twice.
 */
describe('RetentionQueueService (W3.52)', () => {
  type Row = { id: string; category: string; mode: string; status: string; configDays: number | null };

  const build = (options: { readonly days?: number; readonly existing?: Row } = {}) => {
    const rows: Row[] = options.existing === undefined ? [] : [{ ...options.existing }];
    const created: Record<string, unknown>[] = [];
    const intents = { retentionRun: jest.fn(async () => undefined) };
    const transaction = {
      retentionRun: {
        findFirst: jest.fn(async ({ where }: { where: { category: string; mode: string; status: string } }) => {
          const row = rows.find(
            (candidate) =>
              candidate.category === where.category &&
              candidate.mode === where.mode &&
              candidate.status === where.status,
          );
          return row === undefined ? null : { id: row.id };
        }),
        create: jest.fn(async ({ data }: { data: Record<string, unknown> }) => {
          created.push(data);
          const row: Row = {
            id: `run-${rows.length + 1}`,
            category: String(data.category),
            mode: String(data.mode),
            status: String(data.status),
            configDays: (data.configDays as number | undefined) ?? null,
          };
          rows.push(row);
          return { id: row.id };
        }),
      },
    };
    const prisma = { $transaction: jest.fn(async (run: (tx: unknown) => Promise<unknown>) => run(transaction)) };
    const loader = {
      load: jest.fn(async () => ({ retentionDays: { sessions: options.days ?? 90 } })),
    };
    const service = new RetentionQueueService(prisma as never, loader as never, intents as never);
    return { service, rows, created, intents, transaction, prisma };
  };

  it('commits a QUEUED run and its intent in one transaction', async () => {
    const { service, created, intents, transaction, prisma } = build();
    const view = await service.enqueue('sessions', 'DRY_RUN', { principal: { subjectId: 'dpo-1' } });

    expect(prisma.$transaction).toHaveBeenCalledTimes(1);
    expect(view).toEqual({ queued: true, status: 'QUEUED', runId: 'run-1', category: 'sessions', mode: 'DRY_RUN' });
    expect(created[0]).toMatchObject({
      category: 'sessions',
      mode: 'DRY_RUN',
      status: 'QUEUED',
      configDays: 90,
      triggeredByUserId: 'dpo-1',
    });
    expect(intents.retentionRun).toHaveBeenCalledWith(transaction, 'run-1', 'DRY_RUN');
  });

  it('returns the run that is already queued instead of queueing the category twice', async () => {
    const { service, created, intents } = build({
      existing: { id: 'run-9', category: 'sessions', mode: 'EXECUTE', status: 'QUEUED', configDays: 90 },
    });
    const view = await service.enqueue('sessions', 'EXECUTE', { principal: { subjectId: 'dpo-1' } });

    expect(view.runId).toBe('run-9');
    expect(created).toEqual([]);
    expect(intents.retentionRun).not.toHaveBeenCalled();
  });

  it('bumps the run id when the previous one is no longer queued', async () => {
    const { service } = build({
      existing: { id: 'run-9', category: 'sessions', mode: 'EXECUTE', status: 'COMPLETED', configDays: 90 },
    });
    const view = await service.enqueue('sessions', 'EXECUTE', { principal: { subjectId: 'dpo-1' } });
    expect(view.runId).toBe('run-2');
  });

  it('refuses a category whose period is off, before writing anything', async () => {
    const { service, prisma, created } = build({ days: 0 });
    await expect(service.enqueue('sessions', 'EXECUTE', { principal: { subjectId: 'dpo-1' } })).rejects.toBeInstanceOf(
      PrivacyError,
    );
    expect(prisma.$transaction).not.toHaveBeenCalled();
    expect(created).toEqual([]);
  });
});
