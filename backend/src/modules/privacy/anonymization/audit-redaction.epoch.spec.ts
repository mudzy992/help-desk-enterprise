import { computeAuditLogHash, computeAuditMetadataDigest } from '../../audit-log/compute-audit-log-hash';
import { auditHashVersions } from '../../audit-log/build-canonical-audit-payload';
import { auditLogGenesisHash } from '../../audit-log/audit-log.constants';
import { verifyAuditLogChain } from '../../audit-log/verify-audit-log-chain';
import { redactAuditForSubject } from './audit-redaction';

/*
  W3.15 (`BA-privacy-04`) at the redaction boundary, without a database.

  The chain below is real — hashes are computed by the same code that writes them —
  so the assertions are not "the function called update N times" but "the chain the
  function left behind still verifies, and it says who rewrote it".
*/

type Row = {
  id: string;
  createdAt: Date;
  action: string;
  entityType: string;
  entityId: string;
  metadata: Record<string, unknown> | null;
  actorUserId: string | null;
  requestId: string | null;
  organizationalUnitId: string | null;
  previousHash: string | null;
  hash: string;
  hashVersion: number;
  hashAlgorithm: string;
  metadataDigest: string | null;
  chainPartition: string;
  actionSchemaVersion: number;
  redactedAt: Date | null;
};

type EpochRow = {
  id: string;
  sequence: number;
  kind: string;
  erasureId: string | null;
  actorUserId: string | null;
  redactedCount: number;
  sealedCount: number;
  preHeads: Record<string, string>;
  postHeads: Record<string, string>;
  preHeadsDigest: string;
  postHeadsDigest: string;
  firstRowId: string;
  lastRowId: string;
  anchoredAt: Date | null;
  createdAt: Date;
  entries: {
    epochId: string;
    rowId: string;
    ordinal: number;
    previousHash: string | null;
    previousRowHash: string;
    hashVersion: number;
    previousRedactedAt: Date | null;
  }[];
};

const base = new Date('2026-12-03T09:00:00.000Z');

/** Builds a v6 chain, one second apart, exactly like `appendAuditLog` does. */
function buildChain(
  count: number,
  options: { readonly subjectFrom?: number; readonly allSubject?: boolean } = {},
): Row[] {
  const subjectFrom = options.subjectFrom ?? 0;
  const allSubject = options.allSubject ?? false;
  const rows: Row[] = [];
  let previousHash = auditLogGenesisHash;
  for (let index = 0; index < count; index += 1) {
    const createdAt = new Date(base.getTime() + index * 1000);
    const subject = allSubject || index >= subjectFrom;
    const metadata =
      subject && index % 3 === 0
        ? { subject: { email: 'ana@example.com' }, note: `entry ${index}` }
        : { note: `entry ${index}`, detail: { unrelated: true } };
    const metadataDigest = computeAuditMetadataDigest(metadata as never);
    const hash = computeAuditLogHash({
      previousHash,
      action: 'test.entry',
      entityType: 'ticket',
      entityId: `ticket-${index}`,
      metadata: {},
      actorUserId: allSubject || (subject && index % 5 === 0) ? 'user-erased' : 'user-other',
      requestId: null,
      organizationalUnitId: null,
      hashAlgorithm: 'sha256',
      hashVersion: auditHashVersions.v6,
      metadataDigest,
      rowId: `row-${String(index).padStart(4, '0')}`,
      createdAt,
      redactedAt: null,
      chainPartition: 'global',
      actionSchemaVersion: 1,
    });
    rows.push({
      id: `row-${String(index).padStart(4, '0')}`,
      createdAt,
      action: 'test.entry',
      entityType: 'ticket',
      entityId: `ticket-${index}`,
      metadata,
      actorUserId: allSubject || (subject && index % 5 === 0) ? 'user-erased' : 'user-other',
      requestId: null,
      organizationalUnitId: null,
      previousHash,
      hash,
      hashVersion: auditHashVersions.v6,
      hashAlgorithm: 'sha256',
      metadataDigest,
      chainPartition: 'global',
      actionSchemaVersion: 1,
      redactedAt: null,
    });
    previousHash = hash;
  }
  return rows;
}

function chainRecord(row: Row) {
  return {
    id: row.id,
    createdAt: row.createdAt,
    action: row.action,
    entityType: row.entityType,
    entityId: row.entityId,
    metadata: row.metadata,
    actorUserId: row.actorUserId,
    requestId: row.requestId,
    organizationalUnitId: row.organizationalUnitId,
    metadataDigest: row.metadataDigest,
    hashAlgorithm: row.hashAlgorithm,
    hashVersion: row.hashVersion,
    chainPartition: row.chainPartition,
    actionSchemaVersion: row.actionSchemaVersion,
    redactedAt: row.redactedAt,
    previousHash: row.previousHash,
    hash: row.hash,
  };
}

function byChain(left: { createdAt: Date; id: string }, right: { createdAt: Date; id: string }): number {
  return left.createdAt.getTime() - right.createdAt.getTime() || (left.id < right.id ? -1 : left.id > right.id ? 1 : 0);
}

function matchesNeedle(row: Row, userId: string, email: string): boolean {
  return (
    row.actorUserId === userId ||
    row.entityId === userId ||
    JSON.stringify(row.metadata ?? {}).toLowerCase().includes(email.toLowerCase())
  );
}

function buildHarness(options: { readonly rows: Row[]; readonly failOnAuditAppend?: boolean }) {
  const rows = options.rows;
  const epochs: EpochRow[] = [];
  const statements: string[] = [];
  const updates: { id: string; data: Record<string, unknown> }[] = [];
  let epochSequence = 0;

  const transaction = {
    $executeRaw: jest.fn(async (strings: TemplateStringsArray) => {
      statements.push(strings.join('?').replace(/\s+/gu, ' ').trim());
      return 1;
    }),
    $queryRaw: jest.fn(async (strings: TemplateStringsArray, ...values: unknown[]) => {
      const sql = strings.join('?');
      statements.push(sql.replace(/\s+/gu, ' ').trim());
      const [fromCursor, userId, entityIds, email] = values as [string, string, string[], string];
      return rows
        .filter((row) => row.id > fromCursor && row.metadata !== null)
        .filter((row) => entityIds.includes(row.entityId) || row.actorUserId === userId || matchesNeedle(row, userId, email))
        .sort((left, right) => (left.id < right.id ? -1 : 1))
        .slice(0, 500)
        .map((row) => ({ ...row }));
    }),
    auditLog: {
      update: jest.fn(async ({ where, data }: { where: { id: string }; data: Record<string, unknown> }) => {
        updates.push({ id: where.id, data });
        const row = rows.find((candidate) => candidate.id === where.id);
        if (row !== undefined) Object.assign(row, data);
        return row;
      }),
      updateMany: jest.fn(async () => ({ count: 0 })),
      findFirst: jest.fn(async ({ where }: { where?: { id?: { in?: string[] } } }) => {
        const ids = where?.id?.in ?? [];
        const first = [...rows].filter((row) => ids.includes(row.id)).sort(byChain)[0];
        return first === undefined ? null : { id: first.id, createdAt: first.createdAt };
      }),
      findMany: jest.fn(async (args: {
        where?: {
          OR?: unknown[];
          id?: { in?: string[] };
          redactedAt?: { not?: null };
        };
        take?: number;
      }) => {
        const where = args?.where;
        if (where?.id?.in !== undefined) {
          return rows.filter((row) => where.id!.in!.includes(row.id)).map((row) => ({ id: row.id, redactedAt: row.redactedAt }));
        }
        if (where?.redactedAt?.not === null) {
          return rows.filter((row) => row.redactedAt !== null).map((row) => ({ id: row.id, redactedAt: row.redactedAt }));
        }
        // Rewrite page: everything after the cursor in chain order.
        const cursor = extractCursor(where);

        const page = [...rows]
          .sort(byChain)
          .filter((row) => cursor === null || byChain(row, cursor) > 0)
          .slice(0, args?.take ?? 500);
        return page.map(chainRecord);
      }),
      create: jest.fn(async ({ data }: { data: Record<string, unknown> }) => {
        if (options.failOnAuditAppend === true && data.action === 'audit.redacted') {
          throw new Error('audit append failed');
        }
        return { ...data, id: `audit-${String(rows.length + 1)}` };
      }),
      findUnique: jest.fn(async () => null),
    },
    auditChainEpoch: {
      create: jest.fn(async ({ data }: { data: Record<string, unknown> }) => {
        epochSequence += 1;
        const epoch: EpochRow = {
          id: `epoch-${epochSequence}`,
          sequence: epochSequence,
          kind: String(data.kind),
          erasureId: data.erasureId as string | null,
          actorUserId: data.actorUserId as string | null,
          redactedCount: Number(data.redactedCount),
          sealedCount: Number(data.sealedCount),
          preHeads: data.preHeads as Record<string, string>,
          postHeads: data.postHeads as Record<string, string>,
          preHeadsDigest: String(data.preHeadsDigest),
          postHeadsDigest: String(data.postHeadsDigest),
          firstRowId: String(data.firstRowId),
          lastRowId: String(data.lastRowId),
          anchoredAt: null,
          createdAt: new Date(),
          entries: [],
        };
        epochs.push(epoch);
        return { id: epoch.id, sequence: epoch.sequence };
      }),
    },
    auditChainEpochEntry: {
      createMany: jest.fn(async ({ data }: { data: readonly Omit<EpochRow['entries'][number], never>[] }) => {
        const epoch = epochs.at(-1)!;
        epoch.entries.push(...data.map((entry) => ({ ...entry })));
        return { count: data.length };
      }),
    },
  };
  const prisma = {
    // A rejected callback rolls everything back, like the real `$transaction`:
    // the point of the crash test is that no half-rewrite survives.
    $transaction: jest.fn(async (callback: (client: unknown) => Promise<unknown>) => {
      const snapshot = rows.map((row) => ({ ...row }));
      try {
        return await callback(transaction);
      } catch (error) {
        rows.splice(0, rows.length, ...snapshot);
        epochs.length = 0;
        throw error;
      }
    }),
  };
  return { prisma, transaction, rows, epochs, statements, updates };
}

function extractCursor(where: unknown): { createdAt: Date; id: string } | null {
  if (where === null || typeof where !== 'object') return null;
  const or = (where as { OR?: unknown[] }).OR;
  if (!Array.isArray(or)) return null;
  /*
    The keyset cursor arrives in pieces: `createdAt > X` in one OR branch and an
    `AND` of `createdAt = X` plus `id > Y` in another. Collect every fragment —
    a page that cannot be advanced turns the rewrite into an infinite loop, which
    is exactly the failure this harness is meant to catch.
  */
  let createdAt: Date | null = null;
  let id: string | null = null;
  const visit = (node: unknown): void => {
    if (node === null || typeof node !== 'object') return;
    const entry = node as { createdAt?: unknown; id?: { gt?: unknown } };
    if (entry.createdAt instanceof Date) createdAt = entry.createdAt;
    if (typeof entry.id?.gt === 'string' && entry.id.gt !== '') id = entry.id.gt;
    const and = (node as { AND?: unknown[] }).AND;
    if (Array.isArray(and)) and.forEach(visit);
  };
  or.forEach(visit);
  return createdAt === null || id === null ? null : { createdAt, id };
}

const scrubber = {
  identifiers: { displayName: 'Ana Anić', email: 'ana@example.com' },
  scrub: (text: string) => {
    const replaced = text.replace(/ana@example\.com/giu, '[EMAIL]');
    return { text: replaced, count: replaced === text ? 0 : 1 };
  },
  scrubJson: <T,>(value: T) => {
    const text = JSON.stringify(value);
    const replaced = text.replace(/ana@example\.com/giu, '[EMAIL]');
    return replaced === text
      ? { value, count: 0 }
      : { value: JSON.parse(replaced) as T, count: 1 };
  },
};

const eraseInput = {
  userId: 'user-erased',
  email: 'ana@example.com',
  ticketIds: [] as string[],
  scrubber,
  erasureId: 'erasure-1',
  actorUserId: 'admin-1',
};

describe('redactAuditForSubject — the chain epoch (W3.15)', () => {
  it('leaves a chain that still verifies, and rewrites only from the first redacted row', async () => {
    const harness = buildHarness({ rows: buildChain(12, { subjectFrom: 6 }) });
    const before = harness.rows.map((row) => ({ id: row.id, hash: row.hash }));
    const result = await redactAuditForSubject(harness.prisma as never, eraseInput);

    expect(result.redacted).toBeGreaterThan(0);
    // The first six rows are untouched: nothing redacted sits at or before them, so
    // the rewrite starts where the first redacted row is, not at the genesis block.
    expect(harness.rows.slice(0, 6).map((row) => row.hash)).toEqual(before.slice(0, 6).map((row) => row.hash));
    // And every later row was re-linked, so the chain verifies end-to-end again.
    const verification = verifyAuditLogChain({
      records: harness.rows.map((row) => ({ ...chainRecord(row) })) as never,
      hashAlgorithm: 'sha256',
    });
    expect(verification.valid).toBe(true);
    expect(harness.epochs).toHaveLength(1);
  });

  it('records every rewritten row with the hash it carried before', async () => {
    const harness = buildHarness({ rows: buildChain(12) });
    const before = new Map(harness.rows.map((row) => [row.id, row.hash]));
    const result = await redactAuditForSubject(harness.prisma as never, eraseInput);

    const epoch = harness.epochs[0]!;
    expect(epoch.entries).toHaveLength(result.redacted);
    expect(epoch.entries.map((entry) => entry.ordinal)).toEqual([...Array(result.redacted).keys()]);
    for (const entry of epoch.entries) {
      expect(entry.previousRowHash).toBe(before.get(entry.rowId));
    }
    // The heads the epoch signs are the heads the chain ends up with.
    expect(Object.values(epoch.postHeads)[0]).toBe(harness.rows.at(-1)!.hash);
    expect(epoch.entries[0]!.previousHash).toBe(
      harness.rows.find((row) => row.id === epoch.entries[0]!.rowId)!.previousHash,
    );
    const auditEntry = harness.transaction.auditLog.create.mock.calls.at(-1)![0] as {
      data: { metadata: Record<string, unknown> };
    };
    expect(auditEntry.data.metadata).toMatchObject({ epochId: epoch.id, epochSequence: 1 });
    expect(auditEntry.data.metadata).not.toHaveProperty('entriesTruncated');
  });

  it('has no manifest cap: 2100 redacted rows are all recorded (the old metadata list stopped at 2000)', async () => {
    const harness = buildHarness({ rows: buildChain(2_100, { allSubject: true }) });
    const result = await redactAuditForSubject(harness.prisma as never, eraseInput);

    expect(result.redacted).toBe(2_100);
    expect(harness.epochs[0]!.entries).toHaveLength(2_100);
    const auditEntry = harness.transaction.auditLog.create.mock.calls.at(-1)![0] as {
      data: { metadata: Record<string, unknown> };
    };
    // The audit row no longer carries the list at all — the epoch table does, completely.
    expect(auditEntry.data.metadata).toMatchObject({ redacted: 2_100 });
    expect(auditEntry.data.metadata).not.toHaveProperty('entries');
  });

  it('writes nothing when the chain marker cannot be appended (crash leaves no half-rewrite)', async () => {
    const harness = buildHarness({ rows: buildChain(8), failOnAuditAppend: true });
    const snapshot = harness.rows.map((row) => ({ id: row.id, hash: row.hash, redactedAt: row.redactedAt }));
    await expect(redactAuditForSubject(harness.prisma as never, eraseInput)).rejects.toThrow('audit append failed');
    // Inside one transaction: the epoch insert rolls back with the hashes and the marker.
    expect(harness.epochs).toHaveLength(0);
    expect(harness.rows.map((row) => ({ id: row.id, hash: row.hash, redactedAt: row.redactedAt }))).toEqual(snapshot);
  });

  it('serializes against appends with the maintenance lock, exclusive on this side', async () => {
    const harness = buildHarness({ rows: buildChain(4) });
    await redactAuditForSubject(harness.prisma as never, eraseInput);
    // Exclusive maintenance lock: concurrent appends take it shared, so they wait.
    expect(harness.statements[0]).toContain('pg_advisory_xact_lock');
    expect(harness.statements.some((statement) => statement.includes('pg_advisory_xact_lock_shared'))).toBe(true);
  });

  it('records nothing when no row needs redaction', async () => {
    const harness = buildHarness({ rows: buildChain(3).map((row) => ({ ...row, actorUserId: 'user-other', metadata: { note: 'x' } })) });
    const result = await redactAuditForSubject(harness.prisma as never, eraseInput);
    expect(result).toMatchObject({ redacted: 0, sealed: 0, epochId: null, epochSequence: null });
    expect(harness.epochs).toHaveLength(0);
    expect(harness.updates).toHaveLength(0);
  });
});
