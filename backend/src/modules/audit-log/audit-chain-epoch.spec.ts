import {
  auditChainHeadsDigest,
  auditEpochAnchorGraceMs,
  evaluateAuditRedactionEpochs,
  insertAuditChainEpoch,
  verifyAuditRedactionEpochs,
  type AuditChainEpochRecord,
} from './audit-chain-epoch';

/*
  W3.15 (`BA-privacy-04`): the epoch is the record that turns "the chain was
  rewritten" into "the chain was rewritten by this erasure, and here is what it
  said before". These tests pin the two halves separately: what gets written, and
  what a verifier is willing to accept.
*/

const now = new Date('2026-12-03T12:00:00.000Z');

function epoch(overrides: Partial<AuditChainEpochRecord> = {}): AuditChainEpochRecord {
  const preHeads = { global: 'a'.repeat(64) };
  const postHeads = { global: 'b'.repeat(64) };
  return {
    id: 'epoch-1',
    sequence: 1,
    kind: 'REDACTION',
    erasureId: 'erasure-1',
    actorUserId: 'admin-1',
    redactedCount: 2,
    sealedCount: 0,
    preHeads,
    postHeads,
    preHeadsDigest: auditChainHeadsDigest(preHeads),
    postHeadsDigest: auditChainHeadsDigest(postHeads),
    createdAt: new Date(now.getTime() - 60_000),
    anchoredAt: new Date(now.getTime() - 30_000),
    entries: [
      { rowId: 'row-1', ordinal: 0, previousRowHash: 'c'.repeat(64) },
      { rowId: 'row-2', ordinal: 1, previousRowHash: 'd'.repeat(64) },
    ],
    ...overrides,
  };
}

const redactedRows = [
  { id: 'row-1', redactedAt: now },
  { id: 'row-2', redactedAt: now },
];

describe('auditChainHeadsDigest', () => {
  it('is canonical: partition order does not change it, a different head does', () => {
    const left = { global: 'a'.repeat(64), 'ou:1': 'b'.repeat(64) };
    const right = { 'ou:1': 'b'.repeat(64), global: 'a'.repeat(64) };
    expect(auditChainHeadsDigest(left)).toBe(auditChainHeadsDigest(right));
    expect(auditChainHeadsDigest({ ...left, 'ou:1': 'c'.repeat(64) })).not.toBe(auditChainHeadsDigest(left));
  });
});

describe('insertAuditChainEpoch', () => {
  it('signs both head maps and writes the manifest in chunks of 500', async () => {
    const create = jest.fn().mockResolvedValue({ id: 'epoch-9', sequence: 4 });
    const createMany = jest.fn().mockResolvedValue({ count: 0 });
    const entries = Array.from({ length: 1_200 }, (_, index) => ({
      rowId: `row-${index}`,
      ordinal: index,
      previousHash: null,
      previousRowHash: 'e'.repeat(64),
      hashVersion: 6,
      previousRedactedAt: null,
    }));
    const preHeads = { global: 'a'.repeat(64) };
    const postHeads = { global: 'b'.repeat(64) };
    const result = await insertAuditChainEpoch({ auditChainEpoch: { create }, auditChainEpochEntry: { createMany } }, {
      kind: 'REDACTION',
      erasureId: 'erasure-1',
      actorUserId: null,
      redactedCount: 1_200,
      sealedCount: 0,
      preHeads,
      postHeads,
      firstRowId: 'row-0',
      lastRowId: 'row-1199',
      entries,
    });

    expect(result).toEqual({ id: 'epoch-9', sequence: 4 });
    expect(create.mock.calls[0][0].data).toMatchObject({
      preHeadsDigest: auditChainHeadsDigest(preHeads),
      postHeadsDigest: auditChainHeadsDigest(postHeads),
      redactedCount: 1_200,
      firstRowId: 'row-0',
      lastRowId: 'row-1199',
    });
    expect(createMany).toHaveBeenCalledTimes(3);
    expect(createMany.mock.calls.flatMap((call) => call[0].data)).toHaveLength(1_200);
  });
});

describe('evaluateAuditRedactionEpochs', () => {
  it('accepts a complete, anchored rewrite', () => {
    expect(
      evaluateAuditRedactionEpochs({ epochs: [epoch()], rows: redactedRows, redactedRowIds: ['row-1', 'row-2'], now }),
    ).toMatchObject({ ok: true, epochs: 1, redactedRows: 2, unanchoredEpochs: 0 });
  });

  it('rejects a redacted row that no epoch explains — the re-derived chain case', () => {
    expect(
      evaluateAuditRedactionEpochs({
        epochs: [epoch()],
        rows: [...redactedRows, { id: 'row-3', redactedAt: now }],
        redactedRowIds: ['row-1', 'row-2', 'row-3'],
        now,
      }),
    ).toMatchObject({ ok: false, reason: 'UNCOVERED_REDACTION', rowId: 'row-3' });
  });

  it('rejects a row whose redaction was quietly undone', () => {
    expect(
      evaluateAuditRedactionEpochs({
        epochs: [epoch()],
        rows: [{ id: 'row-1', redactedAt: now }, { id: 'row-2', redactedAt: null }],
        redactedRowIds: ['row-1'],
        now,
      }),
    ).toMatchObject({ ok: false, reason: 'ENTRY_WITHOUT_REDACTION', rowId: 'row-2' });
  });

  it('tolerates rows deleted by the retention checkpoint, but not deletions above it', () => {
    const rows = [{ id: 'row-2', redactedAt: now }];
    expect(
      evaluateAuditRedactionEpochs({ epochs: [epoch()], rows, redactedRowIds: ['row-2'], purgedThroughId: 'row-9', now }),
    ).toMatchObject({ ok: true, purgedRows: 1 });
    expect(
      evaluateAuditRedactionEpochs({ epochs: [epoch()], rows, redactedRowIds: ['row-2'], purgedThroughId: 'row-0', now }),
    ).toMatchObject({ ok: false, reason: 'ENTRY_ROW_MISSING', rowId: 'row-1' });
  });

  it('rejects a head map that no longer matches the digest the epoch signed', () => {
    const tampered = epoch({ postHeads: { global: 'f'.repeat(64) } });
    expect(
      evaluateAuditRedactionEpochs({ epochs: [tampered], rows: redactedRows, redactedRowIds: ['row-1', 'row-2'], now }),
    ).toMatchObject({ ok: false, reason: 'EPOCH_DIGEST_MISMATCH' });
  });

  it('rejects a manifest with a gap or a missing row', () => {
    const gapped = epoch({
      entries: [{ rowId: 'row-1', ordinal: 0, previousRowHash: 'c'.repeat(64) }, { rowId: 'row-2', ordinal: 2, previousRowHash: 'd'.repeat(64) }],
    });
    expect(
      evaluateAuditRedactionEpochs({ epochs: [gapped], rows: redactedRows, redactedRowIds: ['row-1', 'row-2'], now }),
    ).toMatchObject({ ok: false, reason: 'EPOCH_ORDER_BROKEN' });
    const short = epoch({ redactedCount: 3 });
    expect(
      evaluateAuditRedactionEpochs({ epochs: [short], rows: redactedRows, redactedRowIds: ['row-1', 'row-2'], now }),
    ).toMatchObject({ ok: false, reason: 'EPOCH_COUNT_MISMATCH' });
  });

  it('fails an epoch that never reached the anchor, but only while anchoring is on', () => {
    const unanchored = epoch({ anchoredAt: null, createdAt: new Date(now.getTime() - auditEpochAnchorGraceMs - 1) });
    expect(
      evaluateAuditRedactionEpochs({ epochs: [unanchored], rows: redactedRows, redactedRowIds: ['row-1', 'row-2'], now }),
    ).toMatchObject({ ok: false, reason: 'EPOCH_UNANCHORED' });
    // Fresh epochs are allowed to wait for the next publish.
    expect(
      evaluateAuditRedactionEpochs({ epochs: [epoch({ anchoredAt: null })], rows: redactedRows, redactedRowIds: ['row-1', 'row-2'], now }),
    ).toMatchObject({ ok: true, unanchoredEpochs: 0 });
    // With the anchor disabled there is nothing to wait for, and no finding to raise.
    expect(
      evaluateAuditRedactionEpochs({
        epochs: [unanchored],
        rows: redactedRows,
        redactedRowIds: ['row-1', 'row-2'],
        now,
        anchorEnabled: false,
      }),
    ).toMatchObject({ ok: true, unanchoredEpochs: null });
  });
});

describe('verifyAuditRedactionEpochs (database read)', () => {
  function client(options: { epochs: AuditChainEpochRecord[]; redactedIds: string[]; rows: { id: string; redactedAt: Date | null }[]; checkpoint?: string | null }) {
    return {
      auditChainEpoch: { findMany: jest.fn().mockResolvedValue(options.epochs) },
      auditLog: {
        findMany: jest.fn(async (args?: object): Promise<readonly { id: string; redactedAt: Date | null }[]> => {
          const where = (args as { where?: { redactedAt?: { not?: null } } } | undefined)?.where;
          return where?.redactedAt?.not === null
            ? options.redactedIds.map((id) => ({ id, redactedAt: null }))
            : options.rows;
        }),
      },
      auditChainCheckpoint: {
        findFirst: jest.fn().mockResolvedValue(options.checkpoint === undefined || options.checkpoint === null ? null : { throughId: options.checkpoint }),
      },
    };
  }

  it('is quiet when nothing was ever redacted', async () => {
    const result = await verifyAuditRedactionEpochs(
      client({ epochs: [], redactedIds: [], rows: [] }),
      { anchorEnabled: false },
    );
    expect(result).toMatchObject({ ok: true, epochs: 0 });
  });

  it('reports the very first redaction that has no epoch', async () => {
    const result = await verifyAuditRedactionEpochs(
      client({ epochs: [], redactedIds: ['row-1'], rows: [] }),
      { anchorEnabled: false },
    );
    expect(result).toMatchObject({ ok: false, reason: 'UNCOVERED_REDACTION', rowId: 'row-1' });
  });

  it('reads the epoch and its covered rows, and passes the retention checkpoint through', async () => {
    const result = await verifyAuditRedactionEpochs(
      client({ epochs: [epoch()], redactedIds: ['row-1', 'row-2'], rows: redactedRows, checkpoint: null }),
      { anchorEnabled: false },
    );
    expect(result).toMatchObject({ ok: true, epochs: 1, redactedRows: 2 });
  });
});
