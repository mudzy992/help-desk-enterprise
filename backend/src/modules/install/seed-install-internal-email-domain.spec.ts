import type { PrismaService } from '../../common/prisma/prisma.service';
import { seedInstallInternalEmailDomain } from './seed-install-internal-email-domain';

type SettingRow = { value: unknown };

function store(initial: Record<string, unknown> = {}) {
  const values = new Map<string, unknown>(Object.entries(initial));
  const operations: string[] = [];
  const transaction = {
    $queryRaw: async (strings: TemplateStringsArray) => {
      expect(strings.join('')).toContain('FOR UPDATE');
      operations.push('settings-lock');
      return [{ revision: 1n }];
    },
    configRevision: {
      findUnique: async () => {
        operations.push('read-revision');
        return { revision: 1n };
      },
      upsert: async () => {
        operations.push('bump-revision');
        return { revision: 2n };
      },
    },
    appSetting: {
      findUnique: async ({ where }: { where: { key: string } }): Promise<SettingRow | null> => {
        operations.push('read-setting');
        return values.has(where.key) ? { value: values.get(where.key) } : null;
      },
      upsert: async ({
        where,
        create,
      }: {
        where: { key: string };
        create: { value: unknown };
      }) => {
        operations.push('upsert-setting');
        values.set(where.key, create.value);
        return {};
      },
    },
  };
  const fake = {
    $transaction: async (work: (tx: typeof transaction) => Promise<unknown>) => {
      operations.push('begin-transaction');
      return work(transaction);
    },
  } as unknown as PrismaService;
  return { fake, values, operations };
}

const key = 'private.notifications.email.internalDomainsCsv';

describe('seedInstallInternalEmailDomain', () => {
  it('holds the shared settings lock in one transaction across its check and upsert', async () => {
    const { fake, values, operations } = store();
    await seedInstallInternalEmailDomain(fake, 'Admin@Klijent.BA');

    expect(values.get(key)).toBe('klijent.ba');
    expect(operations).toEqual([
      'begin-transaction',
      'settings-lock',
      'read-revision',
      'read-setting',
      // upsertInstallSetting re-enters the same transaction and takes the
      // shared lock before it writes (the row lock is re-entrant here).
      'settings-lock',
      'read-revision',
      'upsert-setting',
      'bump-revision',
    ]);
  });

  it('never overwrites a configured value', async () => {
    const { fake, values, operations } = store({ [key]: 'example.com' });
    await seedInstallInternalEmailDomain(fake, 'admin@drugi.ba');
    expect(values.get(key)).toBe('example.com');
    expect(operations).toEqual([
      'begin-transaction',
      'settings-lock',
      'read-revision',
      'read-setting',
    ]);
  });

  it('fills an empty value and ignores malformed addresses', async () => {
    const empty = store({ [key]: '' });
    await seedInstallInternalEmailDomain(empty.fake, 'admin@firma.com');
    expect(empty.values.get(key)).toBe('firma.com');
    const bad = store();
    await seedInstallInternalEmailDomain(bad.fake, 'admin@localhost');
    expect(bad.values.has(key)).toBe(false);
    expect(bad.operations).toEqual([]);
  });

  it('does not throw when the transaction fails', async () => {
    const failing = {
      $transaction: async (work: (tx: unknown) => Promise<unknown>) =>
        work({ appSetting: { findUnique: async () => { throw new Error('db down'); } } }),
    } as unknown as PrismaService;
    await expect(seedInstallInternalEmailDomain(failing, 'a@b.ba')).resolves.toBeUndefined();
  });
});
