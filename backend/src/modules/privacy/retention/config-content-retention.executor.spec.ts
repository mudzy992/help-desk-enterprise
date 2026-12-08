import { createConfigContentRetentionExecutor } from './config-content-retention.executor';
import { computeConfigSnapshotIntegrity } from '../../config-versioning/config-snapshot-integrity';
import { parseConfigSnapshot } from '../../config-versioning/parse-config-snapshot';
import { buildSealedChangeLogDiff, sealedChangeLogReasons } from '../../change-log/sealed-change-log-diff';

/*
  W3.68 (BA-config-versioning-16): a `ConfigVersion` row kept the whole estate forever -
  the snapshot (settings incl. the SMTP and inbound passwords, the catalog, the form
  schemas, the templates), the `ChangeLog` replica with the full before/after pair, and
  the `importMeta` with the step-up identity. There is no delete path for a version, so
  nothing ever left.

  What has to hold: the sweep finds the rows whose period expired (never the ACTIVE one,
  never one created by a user under legal hold, never one already redacted), it rewrites
  the snapshot into a parseable shell with a **recomputed** fingerprint (so the W3.67
  integrity verdict stays `ok`), it clears the identity and the replicas, and a second
  run writes nothing.
*/
describe('configContent retention executor', () => {
  const cutoff = new Date('2027-01-01T00:00:00.000Z');

  const rows = [
    {
      id: 'v-4',
      version: 4,
      scopes: ['settings', 'templates'],
      capturedAt: '2024-03-01T09:15:00.000Z',
      rollbackOfVersion: null,
      importMeta: {
        sourceEnvironment: 'production',
        sourceVersion: 12,
        stepUp: { subjectId: 'user-9', method: 'TOTP' },
        mappings: { service: { vpn: 'service-vpn' } },
        created: 4,
        skipped: 1,
      },
      shadowResult: {
        sampleSize: 200,
        ticketsWithMismatch: 4,
        mismatchRatio: 0.02,
        accepted: true,
        reason: 'accepted',
        runAt: '2026-12-01T10:00:00.000Z',
        actorUserId: 'user-9',
      },
      hasReleaseNotes: true,
      snapshotBytes: 131_072,
      anchor: new Date('2024-03-01T09:20:00.000Z'),
    },
    {
      id: 'v-5',
      version: 5,
      scopes: ['settings'],
      capturedAt: null,
      rollbackOfVersion: 4,
      importMeta: null,
      shadowResult: null,
      hasReleaseNotes: false,
      snapshotBytes: 2_048,
      anchor: new Date('2024-05-01T09:20:00.000Z'),
    },
  ];

  type UpdateArgs = {
    where: Record<string, unknown>;
    data: Record<string, unknown>;
  };

  function fakePrisma(options: {
    readonly rows?: typeof rows;
    readonly preview?: { count: number; oldest: Date | null; newest: Date | null; bytes: bigint | null };
    readonly results?: readonly number[];
  } = {}) {
    const due = options.rows ?? rows;
    const results = options.results ?? due.map(() => 1);
    const updates: UpdateArgs[] = [];
    const tx = {
      configVersion: {
        updateMany: jest.fn(async (args: UpdateArgs) => {
          updates.push(args);
          return { count: results[updates.length - 1] ?? 0 };
        }),
      },
      /* W3.72 (`BA-clog-08`): a retention rewrite opens a named maintenance session. */
      $executeRaw: jest.fn().mockResolvedValue(0),
      changeLog: { updateMany: jest.fn().mockResolvedValue({ count: 2 }) },
    };
    const prisma = {
      ...tx,
      $queryRaw: jest.fn(async (strings: TemplateStringsArray) => {
        const text = strings.join('?');
        if (text.includes('count(*)')) {
          return [
            options.preview ?? {
              count: due.length,
              oldest: due.at(0)?.anchor ?? null,
              newest: due.at(-1)?.anchor ?? null,
              bytes: 133_120n,
            },
          ];
        }
        if (text.includes('"capturedAt"')) return due;
        throw new Error(`neočekivan raw upit: ${text}`);
      }),
      $transaction: jest.fn(async (callback: (client: unknown) => Promise<unknown>) =>
        callback(tx),
      ),
    };
    return { prisma, updates };
  }

  it('counts the versions that are past the period, with the window and the bytes', async () => {
    const { prisma } = fakePrisma();
    const executor = createConfigContentRetentionExecutor(prisma as never);

    await expect(executor.preview(cutoff)).resolves.toEqual({
      count: 2,
      bytes: 133_120n,
      oldestAt: rows[0].anchor,
      newestAt: rows[1].anchor,
    });
    // The anchor is a COALESCE in SQL: the period counts from activation, else creation.
    const [sql] = (prisma.$queryRaw as jest.Mock).mock.calls;
    expect(sql[0].join('?')).toContain('min(COALESCE');
  });

  it('never selects the active version, a held one or an already redacted one', async () => {
    const { prisma } = fakePrisma();
    await createConfigContentRetentionExecutor(prisma as never).preview(cutoff);
    // The predicate is a nested `Prisma.Sql`; its text is what has to carry the rules.
    const [, ...values] = (prisma.$queryRaw as jest.Mock).mock.calls[0] as unknown[];
    const predicate = values
      .map((value) => (value as { strings?: readonly string[] })?.strings?.join('?') ?? '')
      .join(' ');
    expect(predicate).toContain('"snapshotRedactedAt" IS NULL');
    expect(predicate).toContain(`"status"::text <> 'ACTIVE'`);
    expect(predicate).toContain('COALESCE(v."activatedAt", v."createdAt") <');
    expect(predicate).toContain('u."legalHoldAt" IS NULL');
  });

  it('redacts the content, the identity and the replicas in one transaction', async () => {
    const { prisma, updates } = fakePrisma();
    const executor = createConfigContentRetentionExecutor(prisma as never);

    const batch = await executor.executeBatch(cutoff);
    expect(batch.items).toBe(2);
    expect(batch.done).toBe(true);
    expect(batch.failures).toBe(0);
    expect(batch.refs).toEqual(['v4', 'v5']);
    expect(batch.oldestAt).toEqual(rows[0].anchor);
    expect(batch.newestAt).toEqual(rows[1].anchor);

    const [first, second] = updates;
    // Idempotency: every write is a compare-and-set on the marker.
    expect(first.where).toEqual({ id: 'v-4', snapshotRedactedAt: null });

    // The shell stays, the content goes, and it is still a snapshot.
    const snapshot = first.data.snapshot as Record<string, unknown>;
    expect(snapshot.capturedAt).toBe('2024-03-01T09:15:00.000Z');
    expect(snapshot.scopes).toEqual(['settings', 'templates']);
    expect(snapshot.settings).toEqual({});
    expect(() => parseConfigSnapshot(snapshot)).not.toThrow();

    // The fingerprint is recomputed, otherwise the W3.67 read path would call it corrupt.
    const integrity = computeConfigSnapshotIntegrity(snapshot);
    expect(first.data.snapshotHash).toBe(integrity.hash);
    expect(first.data.snapshotBytes).toBe(integrity.bytes);
    expect(integrity.bytes).toBeLessThan(rows[0].snapshotBytes);

    // Identity: the author, the shadow actor and the free-text note.
    expect(first.data.createdByUserId).toBeNull();
    expect(first.data.shadowedByUserId).toBeNull();
    expect(first.data.releaseNotes).toBe('[redacted]');
    expect(first.data.snapshotRedactedAt).toBeInstanceOf(Date);
    expect(first.data.importMeta).toMatchObject({
      sourceEnvironment: 'production',
      sourceVersion: 12,
      created: 4,
      redacted: '[redacted]',
    });
    expect(first.data.importMeta).not.toHaveProperty('stepUp');
    expect((first.data.shadowResult as Record<string, unknown>).ticketsWithMismatch).toBe(4);
    expect(first.data.shadowResult).not.toHaveProperty('actorUserId');

    // A row without notes/import metadata must not gain a fabricated marker.
    expect(second.data).not.toHaveProperty('releaseNotes');
    expect(second.data).not.toHaveProperty('importMeta');
    expect(second.data).not.toHaveProperty('shadowResult');
    // Its `capturedAt` fell back to the row's own instant.
    expect((second.data.snapshot as Record<string, unknown>).capturedAt).toBe(
      '2024-05-01T09:20:00.000Z',
    );

    // The replicas: reason and the before/after snapshot pair.
    expect(prisma.changeLog.updateMany).toHaveBeenCalledWith({
      where: {
        entityType: 'config_version',
        entityId: { in: ['v-4', 'v-5'] },
        reason: { not: '[redacted]' },
      },
      data: {
          reason: '[redacted]',
          diff: buildSealedChangeLogDiff(sealedChangeLogReasons.retention),
        },
    });
  });

  it('counts only the rows it actually wrote, so a concurrent run cannot double-count', async () => {
    const { prisma } = fakePrisma({ results: [0, 1] });
    const batch = await createConfigContentRetentionExecutor(prisma as never).executeBatch(cutoff);
    expect(batch.items).toBe(1);
    // Nothing but the replica sweep ran for the row another worker had already redacted.
    expect(batch.done).toBe(true);
  });

  it('reports the freed bytes and stops when the batch was not full', async () => {
    const { prisma } = fakePrisma({ results: [1, 1] });
    const batch = await createConfigContentRetentionExecutor(prisma as never).executeBatch(cutoff);
    // Both rows shrink; the sum is what the run reports as freed.
    expect(batch.bytes).toBeGreaterThan(0n);
    expect(batch.done).toBe(true);
  });

  it('does nothing when no version is due', async () => {
    const { prisma, updates } = fakePrisma({ rows: [] });
    const batch = await createConfigContentRetentionExecutor(prisma as never).executeBatch(cutoff);
    expect(batch).toEqual({
      items: 0,
      bytes: 0n,
      refs: [],
      oldestAt: null,
      newestAt: null,
      done: true,
      failures: 0,
    });
    expect(updates).toEqual([]);
    expect(prisma.$transaction).not.toHaveBeenCalled();
  });
});
