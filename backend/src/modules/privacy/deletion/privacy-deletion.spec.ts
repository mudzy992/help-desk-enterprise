/**
 * W3.48 (`BA-privacy-05`): blob/filesystem and database deletion are one
 * operation now, and the operation is "commit the intent with the row, delete
 * the file afterwards". These tests pin the three properties the audit asked
 * for, without a database:
 *
 *  - the manifest is idempotent (a tick that runs twice deletes nothing twice);
 *  - nobody flips a row to "deleted"/"expired" before the unlink succeeded;
 *  - a failed unlink is a retried row, a give-up is a quarantined row - never a
 *    silent `catch`.
 */
import { existsSync, mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import {
  enqueueStorageDeletion,
  storageDeletionNamespaces,
  storageDeletionState,
} from '../../../common/storage-write/storage-deletion';
import { PrivacyDeletionReconciler } from './privacy-deletion-reconciler.service';
import { privacyExportFilePath } from '../export/export.service';
import { createRetentionExecutors } from '../retention/retention-executors';

type IntentRow = {
  id: string;
  namespace: string;
  key: string;
  stagingKey: string;
  attempts: number;
  maxAttempts: number;
  [extra: string]: unknown;
};

/** The smallest Prisma that exercises the reconciler: one leased row per pass. */
class FakePrisma {
  readonly created: { where: { namespace_key: { namespace: string; key: string } }; create: Record<string, unknown> }[] = [];
  readonly intents = new Map<string, Record<string, unknown>>();
  readonly exports = new Map<string, Record<string, unknown>>();
  queued: IntentRow[] = [];
  exportUpdates = 0;

  readonly storageWriteIntent = {
    upsert: jest.fn(async (input: { where: { namespace_key: { namespace: string; key: string } }; create: Record<string, unknown> }) => {
      const { namespace, key } = input.where.namespace_key;
      const id = `${namespace}:${key}`;
      if (!this.intents.has(id)) {
        this.created.push(input);
        this.intents.set(id, { ...input.create, attempts: 0, maxAttempts: 5 });
      }
      return { id: (this.intents.get(id)!.id as string) ?? id };
    }),
    findUnique: jest.fn(async (input: { where: { namespace_key: { namespace: string; key: string } } }) => {
      const row = this.intents.get(`${input.where.namespace_key.namespace}:${input.where.namespace_key.key}`);
      return row === undefined ? null : { status: row.status, attempts: row.attempts, lastError: row.lastError ?? null };
    }),
    updateMany: jest.fn(async (input: { where: { id: string }; data: Record<string, unknown> }) => {
      for (const row of this.intents.values()) if (row.id === input.where.id) Object.assign(row, input.data);
      return { count: 1 };
    }),
  };

  readonly privacyExport = {
    updateMany: jest.fn(async (input: { where: { id: string }; data: Record<string, unknown> }) => {
      this.exportUpdates += 1;
      const row = this.exports.get(input.where.id);
      if (row !== undefined) Object.assign(row, input.data);
      return { count: row === undefined ? 0 : 1 };
    }),
  };

  $queryRaw = jest.fn(async () => this.queued.splice(0, 1));
  $transaction = jest.fn(async (run: (tx: FakePrisma) => Promise<unknown>) => run(this));

  /** Puts one leased row in front of the reconciler, as the SQL claim would. */
  lease(row: {
    id: string;
    namespace: string;
    key: string;
    stagingKey: string;
    attempts: number;
    maxAttempts?: number;
    status?: string;
  }): void {
    const { status: _status, ...rest } = row;
    const intent: IntentRow = { maxAttempts: 5, ...rest };
    this.intents.set(`${row.namespace}:${row.key}`, {
      ...intent,
      id: row.id,
      status: 'PROCESSING',
      stagingKey: row.stagingKey,
      attempts: row.attempts,
    });
    this.queued.push(intent);
  }
}

const root = () => mkdtempSync(path.join(tmpdir(), 'privacy-deletion-'));

describe('W3.48 storage deletion manifest', () => {
  it('enqueues once per namespace and key, and reports the same id on every retry', async () => {
    const prisma = new FakePrisma();
    const first = await enqueueStorageDeletion(prisma as never, {
      id: 'intent-1',
      namespace: storageDeletionNamespaces.privacyExport,
      key: 'export-1',
      storageKey: 'export-1.hdx',
    });
    const second = await enqueueStorageDeletion(prisma as never, {
      id: 'intent-2',
      namespace: storageDeletionNamespaces.privacyExport,
      key: 'export-1',
      storageKey: 'export-1.hdx',
    });
    expect(second).toBe(first);
    expect(prisma.created).toHaveLength(1);
    expect(prisma.created[0]).toMatchObject({
      where: { namespace_key: { namespace: 'privacy.export.delete', key: 'export-1' } },
      create: { status: 'PENDING_PROMOTION', stagingKey: 'export-1.hdx', sizeBytes: 0 },
    });
  });

  it('treats the same id in two namespaces as two deletions', async () => {
    const prisma = new FakePrisma();
    await enqueueStorageDeletion(prisma as never, {
      id: 'a',
      namespace: storageDeletionNamespaces.attachment,
      key: 'shared-id',
      storageKey: 'tickets/x/a.bin',
    });
    await enqueueStorageDeletion(prisma as never, {
      id: 'b',
      namespace: storageDeletionNamespaces.inboundRaw,
      key: 'shared-id',
      storageKey: 'raw/a.eml.gz',
    });
    expect(prisma.created).toHaveLength(2);
  });

  it('reads pending, done and quarantined out of the manifest', async () => {
    const prisma = new FakePrisma();
    const namespace = storageDeletionNamespaces.privacyExport;
    await enqueueStorageDeletion(prisma as never, { id: 'x', namespace, key: 'pending', storageKey: 'p.hdx' });
    expect(await storageDeletionState(prisma as never, namespace, 'pending')).toBe('pending');
    prisma.intents.get(`${namespace}:pending`)!.status = 'READY';
    expect(await storageDeletionState(prisma as never, namespace, 'pending')).toBe('done');
    prisma.intents.get(`${namespace}:pending`)!.status = 'FAILED';
    expect(await storageDeletionState(prisma as never, namespace, 'pending')).toBe('failed');
    expect(await storageDeletionState(prisma as never, namespace, 'never-seen')).toBe('absent');
  });

  it('keeps the unlink inside the export root', () => {
    const directory = root();
    expect(privacyExportFilePath(directory, 'abc.hdx')).toBe(path.join(directory, 'abc.hdx'));
    expect(() => privacyExportFilePath(directory, '../etc/passwd')).toThrow('invalid_export_storage_key');
    expect(() => privacyExportFilePath(directory, '/etc/passwd')).toThrow('invalid_export_storage_key');
  });
});

describe('W3.48 retention deletes the attachments in one transaction', () => {
  const ticket = {
    id: 'ticket-1',
    ticketNumber: 'T-1',
    closedAt: new Date('2026-01-01T00:00:00Z'),
    attachments: [
      { id: 'att-1', storagePath: 'tickets/ticket-1/a.bin', sizeBytes: 10 },
      { id: 'att-2', storagePath: 'tickets/ticket-1/b.bin', sizeBytes: 5 },
    ],
  };

  type FakeRetentionPrisma = {
    ticket: { findMany: jest.Mock; update: jest.Mock };
    ticketAttachment: { deleteMany: jest.Mock };
    storageWriteIntent: { upsert: jest.Mock };
    $transaction: jest.Mock;
  };

  const prismaFor = (options: { failTransaction?: boolean } = {}) => {
    const upserts: { namespace: string; key: string }[] = [];
    const prune = {} as FakeRetentionPrisma;
    prune.ticket = {
      findMany: jest.fn(async () => [ticket]),
      update: jest.fn(async () => ({})),
    };
    prune.ticketAttachment = { deleteMany: jest.fn(async () => ({ count: 2 })) };
    prune.storageWriteIntent = {
      upsert: jest.fn(async (input: { where: { namespace_key: { namespace: string; key: string } } }) => {
        upserts.push(input.where.namespace_key);
        return { id: 'intent' };
      }),
    };
    prune.$transaction = jest.fn(async (run: (tx: FakeRetentionPrisma) => Promise<unknown>) => {
      if (options.failTransaction === true) throw new Error('transaction_failed');
      return run(prune);
    });
    return { prune, upserts };
  };

  it('queues every blob and deletes the rows together, without touching the disk', async () => {
    const { prune, upserts } = prismaFor();
    const storage = { remove: jest.fn(async () => undefined), save: jest.fn(), read: jest.fn() };
    const executors = createRetentionExecutors(prune as never, storage as never);
    const result = await executors.attachments.executeBatch(new Date('2026-02-01T00:00:00Z'));
    expect(storage.remove).not.toHaveBeenCalled();
    expect(prune.$transaction).toHaveBeenCalledTimes(1);
    expect(upserts).toEqual([
      { namespace: 'ticket.attachment.delete', key: 'att-1' },
      { namespace: 'ticket.attachment.delete', key: 'att-2' },
    ]);
    expect(prune.ticketAttachment.deleteMany).toHaveBeenCalledWith({ where: { id: { in: ['att-1', 'att-2'] } } });
    expect(prune.ticket.update).toHaveBeenCalledWith({
      where: { id: 'ticket-1' },
      data: { attachmentsPurgedAt: expect.any(Date) },
    });
    expect(result).toMatchObject({ items: 2, bytes: 15n, refs: ['T-1'], failures: 0 });
  });

  it('counts a failed transaction as a failure and reports nothing purged', async () => {
    const { prune } = prismaFor({ failTransaction: true });
    const storage = { remove: jest.fn(async () => undefined), save: jest.fn(), read: jest.fn() };
    const executors = createRetentionExecutors(prune as never, storage as never);
    const result = await executors.attachments.executeBatch(new Date('2026-02-01T00:00:00Z'));
    expect(result.items).toBe(0);
    expect(result.failures).toBe(1);
    expect(result.refs).toEqual([]);
    expect(prune.ticketAttachment.deleteMany).not.toHaveBeenCalled();
  });
});

describe('W3.48 export expiry', () => {
  type FakeExportPrisma = {
    privacyExport: { findMany: jest.Mock; update: jest.Mock; updateMany: jest.Mock };
    storageWriteIntent: { upsert: jest.Mock };
    $transaction: jest.Mock;
  };

  const serviceFor = (rows: { id: string; storageKey: string | null }[]) => {
    const upserts: { namespace: string; key: string; stagingKey: string }[] = [];
    const updates: unknown[] = [];
    const client = {} as FakeExportPrisma;
    client.privacyExport = {
      findMany: jest.fn(async (input: { where: { status?: string } }) => (input.where.status === 'READY' ? rows : [])),
      update: jest.fn(async (input: unknown) => {
        updates.push(input);
        return {};
      }),
      updateMany: jest.fn(async () => ({ count: 0 })),
    };
    client.storageWriteIntent = {
      upsert: jest.fn(
        async (input: {
          where: { namespace_key: { namespace: string; key: string } };
          create: { stagingKey: string };
        }) => {
          upserts.push({
            namespace: input.where.namespace_key.namespace,
            key: input.where.namespace_key.key,
            stagingKey: input.create.stagingKey,
          });
          return { id: 'intent' };
        },
      ),
    };
    client.$transaction = jest.fn(async (run: (tx: FakeExportPrisma) => Promise<unknown>) => run(client));
    return { client, upserts, updates };
  };

  it('queues the file instead of unlinking it and calling it expired', async () => {
    // Imported lazily: the service pulls in the cipher, which needs its key only on use.
    const { PrivacyExportService } = jest.requireActual<typeof import('../export/export.service')>('../export/export.service');
    const { client, upserts, updates } = serviceFor([{ id: 'export-1', storageKey: 'export-1.hdx' }]);
    const service = new PrivacyExportService(
      client as never,
      { load: async () => ({ exportLinkValidDays: 7 }) } as never,
      { remove: jest.fn() } as never,
      root(),
      { exportBuild: async () => undefined } as never,
    );
    const result = await service.maintain(new Date('2026-10-29T00:00:00Z'));
    expect(upserts).toEqual([
      { namespace: 'privacy.export.delete', key: 'export-1', stagingKey: 'export-1.hdx' },
    ]);
    expect(updates).toEqual([]);
    expect(result).toEqual([]);
  });

  it('still expires a row whose storage key is already null', async () => {
    const { PrivacyExportService } = jest.requireActual<typeof import('../export/export.service')>('../export/export.service');
    const { client, upserts } = serviceFor([{ id: 'export-2', storageKey: null }]);
    const service = new PrivacyExportService(
      client as never,
      { load: async () => ({ exportLinkValidDays: 7 }) } as never,
      { remove: jest.fn() } as never,
      root(),
      { exportBuild: async () => undefined } as never,
    );
    await service.maintain(new Date('2026-10-29T00:00:00Z'));
    expect(upserts[0]).toMatchObject({ key: 'export-2', stagingKey: 'export-2.hdx' });
  });
});

describe('W3.48 the reconciler never reports a deletion it did not do', () => {
  const file = (directory: string, name: string): string => {
    const target = path.join(directory, name);
    writeFileSync(target, 'tajna');
    return target;
  };

  it('unlinks first and flips the export to EXPIRED only afterwards', async () => {
    const directory = root();
    const target = file(directory, 'export-1.hdx');
    const prisma = new FakePrisma();
    prisma.exports.set('export-1', { status: 'READY', storageKey: 'export-1.hdx' });
    prisma.lease({
      id: 'intent-1',
      namespace: storageDeletionNamespaces.privacyExport,
      key: 'export-1',
      stagingKey: 'export-1.hdx',
      attempts: 1,
      status: 'PROCESSING',
    });
    const reconciler = new PrivacyDeletionReconciler(prisma as never, directory, { remove: jest.fn() } as never);
    expect(await reconciler.reconcileOne()).toBe(true);
    expect(existsSync(target)).toBe(false);
    expect(prisma.intents.get(`${storageDeletionNamespaces.privacyExport}:export-1`)).toMatchObject({
      status: 'READY',
      lastError: null,
    });
    expect(prisma.exports.get('export-1')).toEqual({ status: 'EXPIRED', storageKey: null });
    expect(prisma.privacyExport.updateMany).toHaveBeenCalledTimes(1);
  });

  it('leaves the row READY when the unlink fails, and retries with backoff', async () => {
    const directory = root();
    // A directory cannot be unlinked: a deterministic, portable failure.
    mkdirSync(path.join(directory, 'export-2.hdx'));
    const prisma = new FakePrisma();
    prisma.exports.set('export-2', { status: 'READY', storageKey: 'export-2.hdx' });
    prisma.lease({
      id: 'intent-2',
      namespace: storageDeletionNamespaces.privacyExport,
      key: 'export-2',
      stagingKey: 'export-2.hdx',
      attempts: 1,
      status: 'PROCESSING',
    });
    const reconciler = new PrivacyDeletionReconciler(prisma as never, directory, { remove: jest.fn() } as never);
    expect(await reconciler.reconcileOne()).toBe(true);
    const intent = prisma.intents.get(`${storageDeletionNamespaces.privacyExport}:export-2`)!;
    expect(intent.status).toBe('PENDING_PROMOTION');
    expect(String(intent.lastError)).toContain('EISDIR');
    expect(intent.nextAttemptAt).toBeInstanceOf(Date);
    // No false "expired": the status flip never ran.
    expect(prisma.privacyExport.updateMany).not.toHaveBeenCalled();
    expect(prisma.exports.get('export-2')).toEqual({ status: 'READY', storageKey: 'export-2.hdx' });
  });

  it('quarantines the last attempt instead of dropping it', async () => {
    const directory = root();
    mkdirSync(path.join(directory, 'export-3.hdx'));
    const prisma = new FakePrisma();
    prisma.exports.set('export-3', { status: 'READY', storageKey: 'export-3.hdx' });
    prisma.lease({
      id: 'intent-3',
      namespace: storageDeletionNamespaces.privacyExport,
      key: 'export-3',
      stagingKey: 'export-3.hdx',
      attempts: 5,
      maxAttempts: 5,
      status: 'PROCESSING',
    });
    const reconciler = new PrivacyDeletionReconciler(prisma as never, directory, { remove: jest.fn() } as never);
    await reconciler.reconcileOne();
    const intent = prisma.intents.get(`${storageDeletionNamespaces.privacyExport}:export-3`)!;
    expect(intent.status).toBe('FAILED');
    expect(String(intent.lastError)).toContain('EISDIR');
    expect(prisma.exports.get('export-3')).toMatchObject({ status: 'READY' });
  });

  it('treats a file that is already gone as deleted', async () => {
    const directory = root();
    const prisma = new FakePrisma();
    prisma.exports.set('export-4', { status: 'READY', storageKey: 'export-4.hdx' });
    prisma.lease({
      id: 'intent-4',
      namespace: storageDeletionNamespaces.privacyExport,
      key: 'export-4',
      stagingKey: 'export-4.hdx',
      attempts: 1,
      status: 'PROCESSING',
    });
    const reconciler = new PrivacyDeletionReconciler(prisma as never, directory, { remove: jest.fn() } as never);
    await reconciler.reconcileOne();
    expect(prisma.intents.get(`${storageDeletionNamespaces.privacyExport}:export-4`)).toMatchObject({ status: 'READY' });
    expect(prisma.exports.get('export-4')).toEqual({ status: 'EXPIRED', storageKey: null });
  });

  it('does not touch an export when it deletes a raw mail, and drains until empty', async () => {
    const directory = root();
    const prisma = new FakePrisma();
    const removed: string[] = [];
    prisma.lease({
      id: 'intent-5',
      namespace: storageDeletionNamespaces.inboundRaw,
      key: 'mail-1',
      stagingKey: '2026-01/raw.eml.gz',
      attempts: 1,
      status: 'PROCESSING',
    });
    const reconciler = new PrivacyDeletionReconciler(
      prisma as never,
      directory,
      { remove: jest.fn(async (key: string) => void removed.push(key)) } as never,
    );
    await reconciler.drain();
    expect(removed).toEqual(['2026-01/raw.eml.gz']);
    expect(prisma.intents.get(`${storageDeletionNamespaces.inboundRaw}:mail-1`)).toMatchObject({ status: 'READY' });
    expect(prisma.privacyExport.updateMany).not.toHaveBeenCalled();
    expect(await reconciler.reconcileOne()).toBe(false);
  });
});
