import { changeLogGenesisHash } from '../modules/change-log/change-log.constants';
import {
  buildChangeLogCheckpoint,
  type ChangeLogCheckpointHead,
} from '../modules/change-log/change-log-checkpoint';
import { computeChangeLogDiffDigest, computeChangeLogHash } from '../modules/change-log/compute-change-log-hash';
import type { ChangeLogChainRecord } from '../modules/change-log/verify-change-log-chain';
import {
  formatVerifyReport,
  verifyChangeLog,
  writeChangeLogCheckpoint,
  type ChangeLogIntegrityRow,
} from './change-log-integrity';

/*
  W3.72 (`BA-clog-08`): the verification job has to survive the size of the table.

  It therefore reads the log page by page and verifies each page against the heads
  the previous one produced. These tests pin exactly that: paging must not change
  the answer, a tampered row must stop the walk at the first break, and a
  checkpoint must let verification continue after legitimate removals instead of
  reporting the gap as tampering.
*/

type Row = ChangeLogIntegrityRow;

const diff = (value: string) => ({ changes: [], before: value, after: value }) as never;

function chain(rows: readonly { id: string; value: string; partition?: string; at?: string }[]): Row[] {
  const heads = new Map<string, string>();
  return rows.map((row, index) => {
    const partition = row.partition ?? 'setting';
    const previousHash = heads.get(partition) ?? changeLogGenesisHash;
    const createdAt = new Date(row.at ?? `2026-12-21T09:00:0${index}.000Z`);
    const recordDiff = diff(row.value);
    const hash = computeChangeLogHash({
      previousHash,
      id: row.id,
      createdAt,
      chainPartition: partition,
      entityType: partition,
      entityId: `entity-${row.id}`,
      reason: `reason ${row.id}`,
      actorUserId: 'user-1',
      actorType: 'user',
      actorSubject: 'user-1',
      actorLabel: 'Amra Hodžić',
      diffDigest: computeChangeLogDiffDigest(recordDiff),
    });
    heads.set(partition, hash);
    return {
      id: row.id,
      entityType: partition,
      entityId: `entity-${row.id}`,
      reason: `reason ${row.id}`,
      actorUserId: 'user-1',
      actorType: 'user',
      actorSubject: 'user-1',
      actorLabel: 'Amra Hodžić',
      diff: recordDiff,
      createdAt,
      hashVersion: 2,
      chainPartition: partition,
      previousHash,
      hash,
      sealedAt: null,
    };
  });
}

function chainOrder(left: Row, right: Row): number {
  if (left.chainPartition !== right.chainPartition) {
    return left.chainPartition.localeCompare(right.chainPartition);
  }
  const byTime = left.createdAt.getTime() - right.createdAt.getTime();
  return byTime !== 0 ? byTime : left.id.localeCompare(right.id);
}

function fakeClient(
  rows: readonly Row[],
  options: { readonly checkpointHeads?: Record<string, ChangeLogCheckpointHead> } = {},
) {
  const sorted = [...rows].sort(chainOrder);
  const written: Record<string, unknown>[] = [];
  const reads: number[] = [];
  const client = {
    changeLog: {
      findMany: async (args: Record<string, unknown>) => {
        const where = (args.where ?? {}) as Record<string, unknown>;
        let pool = sorted;
        if (typeof where.chainPartition === 'string') {
          pool = pool.filter((row) => row.chainPartition === where.chainPartition);
        }
        if (where.hash !== undefined) pool = pool.filter((row) => row.hash !== null);
        const cursor = args.cursor as { id: string } | undefined;
        const skip = (args.skip as number | undefined) ?? 0;
        if (cursor !== undefined) {
          const index = pool.findIndex((row) => row.id === cursor.id);
          pool = pool.slice(index + skip);
        }
        const take = (args.take as number | undefined) ?? pool.length;
        reads.push(take);
        return pool.slice(0, take);
      },
    },
    changeLogCheckpoint: {
      findFirst: async () =>
        options.checkpointHeads === undefined
          ? null
          : {
              id: 'cp-1',
              createdAt: new Date('2026-12-22T00:00:00.000Z'),
              rowCount: sorted.length,
              partitionHeads: options.checkpointHeads,
              headsDigest: 'digest',
              note: null,
            },
      create: async ({ data }: { data: Record<string, unknown> }) => {
        written.push(data);
        return { id: 'cp-2', ...data };
      },
    },
  };
  return { client: client as never, written, reads };
}

describe('change-log integrity CLI (W3.72)', () => {
  it('verifies an intact log across several pages', async () => {
    const rows = chain([
      { id: 'a', value: 'one' },
      { id: 'b', value: 'two' },
      { id: 'c', value: 'three' },
    ]);
    const { client, reads } = fakeClient(rows);

    const report = await verifyChangeLog(client, { batchSize: 2 });

    expect(report).toMatchObject({ ok: true, checked: 3, legacy: 0, sealed: 0, partitions: 1 });
    expect(reads.length).toBeGreaterThan(1);
    if (report.ok) expect(report.heads.setting).toBe(rows[2].hash);
  });

  it('stops at the first break and says which row it is', async () => {
    const rows = chain([
      { id: 'a', value: 'one' },
      { id: 'b', value: 'two' },
    ]);
    const tampered = [{ ...rows[0], diff: diff('rewritten') }, rows[1]];
    const { client } = fakeClient(tampered);

    const report = await verifyChangeLog(client, { batchSize: 1 });

    expect(report.ok).toBe(false);
    expect(report.failure).toMatchObject({ reason: 'HASH_MISMATCH', recordId: 'a', position: 0 });
  });

  it('filters by partition without comparing across them', async () => {
    const rows = chain([
      { id: 'a', value: 'one', partition: 'setting' },
      { id: 'b', value: 'two', partition: 'ticket' },
      { id: 'c', value: 'three', partition: 'setting' },
    ]);
    const { client } = fakeClient(rows);

    const report = await verifyChangeLog(client, { partition: 'ticket' });

    expect(report).toMatchObject({ ok: true, checked: 1, partitions: 1 });
  });

  it('continues after a checkpoint instead of reporting the removed prefix', async () => {
    const rows = chain([
      { id: 'a', value: 'one' },
      { id: 'b', value: 'two' },
      { id: 'c', value: 'three' },
    ]);
    const heads: Record<string, ChangeLogCheckpointHead> = {
      setting: {
        hash: rows[1].hash as string,
        throughCreatedAt: rows[1].createdAt.toISOString(),
        throughId: rows[1].id,
      },
    };
    const { client } = fakeClient(rows, { checkpointHeads: heads });

    const report = await verifyChangeLog(client, { checkpointId: 'latest' });

    expect(report).toMatchObject({ ok: true, checked: 1, checkpointId: 'cp-1' });
  });

  it('refuses a pre-chain row that appears after hashed rows', async () => {
    const rows = chain([{ id: 'a', value: 'one' }]);
    const injected: Row = {
      ...rows[0],
      id: 'injected',
      hashVersion: 0,
      hash: null,
      previousHash: null,
      createdAt: new Date('2026-12-21T09:00:09.000Z'),
    };
    const { client } = fakeClient([rows[0], injected]);

    const report = await verifyChangeLog(client, {});

    expect(report).toMatchObject({
      ok: false,
      failure: { reason: 'LEGACY_AFTER_CHAIN', recordId: 'injected' },
    });
  });

  it('publishes a checkpoint with the head of every partition', async () => {
    const rows = chain([
      { id: 'a', value: 'one', partition: 'setting' },
      { id: 'b', value: 'two', partition: 'ticket' },
      { id: 'c', value: 'three', partition: 'setting' },
    ]);
    const { client, written } = fakeClient(rows);

    const result = await writeChangeLogCheckpoint(client, { note: 'monthly archive' });

    expect(result.rowCount).toBe(3);
    expect(result.heads.setting.hash).toBe(rows[2].hash);
    expect(result.heads.ticket.hash).toBe(rows[1].hash);
    expect(written).toHaveLength(1);
    expect(written[0]).toMatchObject({ note: 'monthly archive' });
    expect(
      buildChangeLogCheckpoint({
        partitionHeads: result.heads,
        rowCount: result.rowCount,
      }).headsDigest,
    ).toBe(result.headsDigest);
  });

  it('prints a readable verdict for a break instead of only an exit code', async () => {
    const rows = chain([
      { id: 'a', value: 'one' },
      { id: 'b', value: 'two' },
    ]);
    const { client } = fakeClient([rows[0], { ...rows[1], previousHash: 'f'.repeat(64) }]);

    const report = await verifyChangeLog(client, {});
    const lines = formatVerifyReport(report);

    expect(lines[0]).toContain('PREKINUTA');
    expect(lines[0]).toContain('LINK_MISMATCH');
    expect(lines[1]).toContain('b');
  });
});
