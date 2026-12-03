import type { PrismaService } from '../../common/prisma/prisma.service';
import { SettingsError, settingsErrorCodes } from './settings.error';
import {
  isConcurrencyConflict,
  runSettingsTransaction,
  settingsTransactionMaxAttempts,
} from './settings-transaction';

function prismaRunning(...failures: readonly unknown[]) {
  let attempt = 0;
  return {
    attempts: () => attempt,
    prisma: {
      $transaction: async <T>(work: (transaction: unknown) => Promise<T>): Promise<T> => {
        attempt += 1;
        const failure = failures[attempt - 1];
        if (failure !== undefined) {
          throw failure;
        }
        return work({});
      },
    } as unknown as PrismaService,
  };
}

const writeConflict = Object.assign(new Error('Transaction failed due to a write conflict'), {
  code: 'P2034',
});

describe('settings transaction (W3.26, BA-settings-03)', () => {
  it('names PostgreSQL and Prisma concurrency failures, and nothing else', () => {
    expect(isConcurrencyConflict(writeConflict)).toBe(true);
    expect(isConcurrencyConflict(Object.assign(new Error('x'), { code: '40001' }))).toBe(true);
    expect(isConcurrencyConflict(Object.assign(new Error('x'), { code: '40P01' }))).toBe(true);
    expect(isConcurrencyConflict(new Error('could not serialize access due to concurrent update'))).toBe(true);
    expect(isConcurrencyConflict(new Error('deadlock detected'))).toBe(true);
    expect(isConcurrencyConflict(Object.assign(new Error('x'), { code: 'P2002' }))).toBe(false);
    expect(isConcurrencyConflict(new Error('connection refused'))).toBe(false);
    expect(isConcurrencyConflict('P2034')).toBe(false);
  });

  it('retries a write conflict once and returns the second attempt', async () => {
    const { prisma, attempts } = prismaRunning(writeConflict);
    await expect(runSettingsTransaction(prisma, async () => 'saved')).resolves.toBe('saved');
    expect(attempts()).toBe(2);
    expect(settingsTransactionMaxAttempts).toBe(2);
  });

  it('reports a persistent conflict as CONFIG_STALE, not as a random 500', async () => {
    const { prisma, attempts } = prismaRunning(writeConflict, writeConflict);
    const failure = await runSettingsTransaction(prisma, async () => 'never').catch(
      (error: unknown) => error,
    );
    expect(failure).toBeInstanceOf(SettingsError);
    expect((failure as SettingsError).code).toBe(settingsErrorCodes.configStale);
    expect((failure as SettingsError).details).toMatchObject({ retryable: true });
    expect(attempts()).toBe(2);
  });

  it('never retries an ordinary error or its own refusal', async () => {
    const broken = new Error('connection refused');
    const first = prismaRunning(broken);
    await expect(runSettingsTransaction(first.prisma, async () => 'x')).rejects.toBe(broken);
    expect(first.attempts()).toBe(1);

    const refusal = new SettingsError('dependencies are not met', settingsErrorCodes.dependencyUnmet);
    const second = prismaRunning(refusal);
    await expect(runSettingsTransaction(second.prisma, async () => 'x')).rejects.toBe(refusal);
    expect(second.attempts()).toBe(1);
  });
});
