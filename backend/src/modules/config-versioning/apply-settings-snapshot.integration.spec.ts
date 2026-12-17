import { PrismaPg } from '@prisma/adapter-pg';
import { PrismaClient } from '../../generated/prisma/client';
import type { PrismaService } from '../../common/prisma/prisma.service';
import { ensureManualDirectorySyncSettings } from '../directory-sync/seed-manual-directory-catalog';
import { seedInstallInternalEmailDomain } from '../install/seed-install-internal-email-domain';
import { applicationSettings } from '../settings/definitions/application-settings';
import { createSettingsRegistry } from '../settings/registry/create-settings-registry';
import { settingKeys } from '../settings/setting-keys';
import { applySettingsSnapshot } from './apply-settings-snapshot';
import { createConfigSnapshotFixture } from './create-config-snapshot-fixture';

/*
  W3.27 regression proofs against two real PostgreSQL connections:

  * `seedManualDirectoryCatalog` used to check each default with `findUnique`
    and call `AppSetting.create` without the common settings lock.
  * the install super-admin's email-domain seed passed the root PrismaClient to
    a helper that issued `FOR UPDATE` in autocommit, releasing the lock before
    its separate upsert.

  Each test holds the seed transaction open after its setting write, starts a
  real snapshot apply on another connection, and proves activation waits on
  ConfigRevision before its first AppSetting upsert.
*/

const url = process.env.PRIVACY_IT_DATABASE_URL;
const describeIfDatabase = url ? describe : describe.skip;
const directorySettingKeys = [
  settingKeys.privateAuthAdReadEnabled,
  settingKeys.privateAuthAdReadUsersBaseDn,
  settingKeys.privateAuthAdReadGroupsBaseDn,
] as const;
const installEmailDomainSettingKey = settingKeys.privateNotificationsEmailInternalDomainsCsv;
const coordinatedSettingKeys = [...directorySettingKeys, installEmailDomainSettingKey] as const;

function createSignal() {
  let resolve!: () => void;
  const promise = new Promise<void>((resolvePromise) => {
    resolve = resolvePromise;
  });
  let settled = false;
  return {
    promise,
    get isSettled() {
      return settled;
    },
    resolve: () => {
      if (settled) return;
      settled = true;
      resolve();
    },
  };
}

type TransactionSignals = {
  readonly settingsLockRequested: ReturnType<typeof createSignal>;
  readonly settingReadRequested: ReturnType<typeof createSignal>;
  readonly settingCreateRequested: ReturnType<typeof createSignal>;
  readonly settingUpsertRequested: ReturnType<typeof createSignal>;
};

type DirectorySeedSignals = TransactionSignals & {
  readonly transactionCallbackCompleted: ReturnType<typeof createSignal>;
  readonly releaseTransactionCommit: ReturnType<typeof createSignal>;
};

function instrumentTransaction(transaction: object, signals: TransactionSignals): object {
  return new Proxy(transaction, {
    get(target, property) {
      if (property === '$queryRaw') {
        const original = Reflect.get(target, property, target);
        if (typeof original !== 'function') return original;
        return (strings: TemplateStringsArray, ...values: readonly unknown[]) => {
          if (strings.join('').includes('FOR UPDATE')) {
            signals.settingsLockRequested.resolve();
          }
          return Reflect.apply(original, target, [strings, ...values]);
        };
      }
      if (property === 'appSetting') {
        const delegate = Reflect.get(target, property, target);
        if (
          delegate === null ||
          (typeof delegate !== 'object' && typeof delegate !== 'function')
        ) {
          return delegate;
        }
        return new Proxy(delegate, {
          get(delegateTarget, method) {
            const original = Reflect.get(delegateTarget, method, delegateTarget);
            if (typeof original !== 'function') return original;
            if (method === 'findUnique') {
              return (...args: readonly unknown[]) => {
                signals.settingReadRequested.resolve();
                return Reflect.apply(original, delegateTarget, args);
              };
            }
            if (method === 'create') {
              return (...args: readonly unknown[]) => {
                signals.settingCreateRequested.resolve();
                return Reflect.apply(original, delegateTarget, args);
              };
            }
            if (method === 'upsert') {
              return (...args: readonly unknown[]) => {
                signals.settingUpsertRequested.resolve();
                return Reflect.apply(original, delegateTarget, args);
              };
            }
            return original.bind(delegateTarget);
          },
        });
      }
      const value = Reflect.get(target, property, target);
      return typeof value === 'function' ? value.bind(target) : value;
    },
  });
}

function createTrackingPrisma(
  client: PrismaClient,
  signals: DirectorySeedSignals,
): PrismaService {
  return {
    $transaction: (work: (transaction: unknown) => Promise<unknown>) =>
      client.$transaction(async (transaction) => {
        const result = await work(instrumentTransaction(transaction, signals));
        // Keep the inserts and the settings-row lock uncommitted until the test
        // has started the competing snapshot transaction on the other connection.
        signals.transactionCallbackCompleted.resolve();
        await signals.releaseTransactionCommit.promise;
        return result;
      }),
  } as unknown as PrismaService;
}

async function signalOccursWithin(
  signal: Promise<void>,
  timeoutMilliseconds: number,
): Promise<boolean> {
  return new Promise<boolean>((resolve) => {
    const timer = setTimeout(() => resolve(false), timeoutMilliseconds);
    signal.then(() => {
      clearTimeout(timer);
      resolve(true);
    });
  });
}

describeIfDatabase('config snapshot vs settings bootstrap writers (W3.27)', () => {
  jest.setTimeout(120_000);
  const registry = createSettingsRegistry(applicationSettings);
  let clientA: PrismaClient;
  let clientB: PrismaClient;

  beforeAll(() => {
    clientA = new PrismaClient({ adapter: new PrismaPg({ connectionString: url! }) });
    clientB = new PrismaClient({ adapter: new PrismaPg({ connectionString: url! }) });
  });

  beforeEach(async () => {
    await clientA.appSetting.deleteMany({
      where: { key: { in: [...coordinatedSettingKeys] } },
    });
  });

  afterAll(async () => {
    await clientA.appSetting.deleteMany({
      where: { key: { in: [...coordinatedSettingKeys] } },
    });
    await clientA.$disconnect();
    await clientB.$disconnect();
  });

  it('queues snapshot upserts behind the seed check-and-create transaction', async () => {
    const snapshotValues = {
      [settingKeys.privateAuthAdReadEnabled]: false,
      [settingKeys.privateAuthAdReadUsersBaseDn]: 'OU=SnapshotUsers,DC=example,DC=test',
      [settingKeys.privateAuthAdReadGroupsBaseDn]: 'OU=SnapshotGroups,DC=example,DC=test',
    };
    const snapshot = createConfigSnapshotFixture({ settings: snapshotValues });
    const seedSignals: DirectorySeedSignals = {
      settingsLockRequested: createSignal(),
      settingReadRequested: createSignal(),
      settingCreateRequested: createSignal(),
      settingUpsertRequested: createSignal(),
      transactionCallbackCompleted: createSignal(),
      releaseTransactionCommit: createSignal(),
    };
    const seed = ensureManualDirectorySyncSettings(
      createTrackingPrisma(clientB, seedSignals),
      {
        usersBaseDistinguishedName: 'OU=SeedUsers,DC=example,DC=test',
        groupsBaseDistinguishedName: 'OU=SeedGroups,DC=example,DC=test',
      },
    );
    const seedOutcome = seed.then(
      () => ({ ok: true as const }),
      (error: unknown) => ({ ok: false as const, error }),
    );

    let snapshotOutcomePromise:
      | Promise<{ ok: true } | { ok: false; error: unknown }>
      | undefined;
    let seedTransactionReady = false;
    let snapshotLockRequested = false;
    let snapshotUpsertStartedBeforeSeedCommit = false;

    try {
      seedTransactionReady = await signalOccursWithin(
        seedSignals.transactionCallbackCompleted.promise,
        5_000,
      );
      if (seedTransactionReady) {
        const snapshotSignals: TransactionSignals = {
          settingsLockRequested: createSignal(),
          settingReadRequested: createSignal(),
          settingCreateRequested: createSignal(),
          settingUpsertRequested: createSignal(),
        };
        const snapshotTransaction = clientA.$transaction((transaction) =>
          applySettingsSnapshot(
            instrumentTransaction(transaction, snapshotSignals) as never,
            snapshot,
            registry,
          ),
        );
        snapshotOutcomePromise = snapshotTransaction.then(
          () => ({ ok: true as const }),
          (error: unknown) => ({ ok: false as const, error }),
        );
        snapshotLockRequested = await signalOccursWithin(
          snapshotSignals.settingsLockRequested.promise,
          5_000,
        );
        if (snapshotLockRequested) {
          snapshotUpsertStartedBeforeSeedCommit = await signalOccursWithin(
            snapshotSignals.settingUpsertRequested.promise,
            100,
          );
        }
      }
    } finally {
      // Release even on assertion/setup failure so neither connection is stranded.
      seedSignals.releaseTransactionCommit.resolve();
    }

    const [seedResult, snapshotResult] = await Promise.all([
      seedOutcome,
      snapshotOutcomePromise ??
        Promise.resolve({ ok: false as const, error: new Error('snapshot did not start') }),
    ]);
    expect(seedTransactionReady).toBe(true);
    expect(seedResult).toEqual({ ok: true });
    expect(seedSignals.settingsLockRequested.isSettled).toBe(true);
    expect(seedSignals.settingCreateRequested.isSettled).toBe(true);
    expect(snapshotLockRequested).toBe(true);
    expect(snapshotUpsertStartedBeforeSeedCommit).toBe(false);
    expect(snapshotResult).toEqual({ ok: true });

    const rows = await clientA.appSetting.findMany({
      where: { key: { in: [...directorySettingKeys] } },
      select: { key: true, value: true },
    });
    expect(new Map(rows.map((row) => [row.key, row.value]))).toEqual(
      new Map(Object.entries(snapshotValues)),
    );
  });

  it('queues activation behind the transactional install email-domain seed writer', async () => {
    const snapshotValue = 'activation.example.test';
    const snapshot = createConfigSnapshotFixture({
      settings: { [installEmailDomainSettingKey]: snapshotValue },
    });
    const seedSignals: DirectorySeedSignals = {
      settingsLockRequested: createSignal(),
      settingReadRequested: createSignal(),
      settingCreateRequested: createSignal(),
      settingUpsertRequested: createSignal(),
      transactionCallbackCompleted: createSignal(),
      releaseTransactionCommit: createSignal(),
    };
    const seed = seedInstallInternalEmailDomain(
      createTrackingPrisma(clientB, seedSignals),
      'admin@seed.example.test',
    );
    const seedOutcome = seed.then(
      () => ({ ok: true as const }),
      (error: unknown) => ({ ok: false as const, error }),
    );

    let snapshotOutcomePromise:
      | Promise<{ ok: true } | { ok: false; error: unknown }>
      | undefined;
    let seedTransactionReady = false;
    let snapshotLockRequested = false;
    let snapshotUpsertStartedBeforeSeedCommit = false;

    try {
      seedTransactionReady = await signalOccursWithin(
        seedSignals.transactionCallbackCompleted.promise,
        5_000,
      );
      if (seedTransactionReady) {
        const snapshotSignals: TransactionSignals = {
          settingsLockRequested: createSignal(),
          settingReadRequested: createSignal(),
          settingCreateRequested: createSignal(),
          settingUpsertRequested: createSignal(),
        };
        const snapshotTransaction = clientA.$transaction((transaction) =>
          applySettingsSnapshot(
            instrumentTransaction(transaction, snapshotSignals) as never,
            snapshot,
            registry,
          ),
        );
        snapshotOutcomePromise = snapshotTransaction.then(
          () => ({ ok: true as const }),
          (error: unknown) => ({ ok: false as const, error }),
        );
        snapshotLockRequested = await signalOccursWithin(
          snapshotSignals.settingsLockRequested.promise,
          5_000,
        );
        if (snapshotLockRequested) {
          snapshotUpsertStartedBeforeSeedCommit = await signalOccursWithin(
            snapshotSignals.settingUpsertRequested.promise,
            100,
          );
        }
      }
    } finally {
      // Release even on assertion/setup failure so neither connection is stranded.
      seedSignals.releaseTransactionCommit.resolve();
    }

    const [seedResult, snapshotResult] = await Promise.all([
      seedOutcome,
      snapshotOutcomePromise ??
        Promise.resolve({ ok: false as const, error: new Error('snapshot did not start') }),
    ]);
    expect(seedTransactionReady).toBe(true);
    expect(seedResult).toEqual({ ok: true });
    expect(seedSignals.settingsLockRequested.isSettled).toBe(true);
    expect(seedSignals.settingUpsertRequested.isSettled).toBe(true);
    expect(snapshotLockRequested).toBe(true);
    expect(snapshotUpsertStartedBeforeSeedCommit).toBe(false);
    expect(snapshotResult).toEqual({ ok: true });

    const row = await clientA.appSetting.findUnique({
      where: { key: installEmailDomainSettingKey },
      select: { value: true },
    });
    expect(row?.value).toBe(snapshotValue);
  });
});
