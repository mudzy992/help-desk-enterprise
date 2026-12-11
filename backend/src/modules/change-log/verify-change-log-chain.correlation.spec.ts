import { changeLogGenesisHash } from './change-log.constants';
import {
  changeLogHashVersions,
  computeChangeLogDiffDigest,
  computeChangeLogHash,
} from './compute-change-log-hash';
import { verifyChangeLogChain, type ChangeLogChainRecord } from './verify-change-log-chain';

/*
  W3.78 (`BA-clog-14`): two claims the verifier now checks beyond "the content
  still hashes".

  1. A v3 row commits to its correlation ids, so a rewritten `requestId` — pointing
     the trail at another request — stops verifying.
  2. The total order must agree with the chain: a row whose `sequence` says it came
     before its predecessor in the same partition means one of the two moved.
     Rows written before the sequence existed have none and are not asked for one.
*/

const reason = 'mode changed';

function row(input: {
  readonly id: string;
  readonly sequence: bigint | null;
  readonly requestId?: string | null;
  readonly at?: string;
}): ChangeLogChainRecord {
  const createdAt = new Date(input.at ?? '2026-12-30T09:00:00.000Z');
  const diff = { changes: [], before: 'local', after: 'entra_ad' } as never;
  return {
    id: input.id,
    entityType: 'setting',
    entityId: 'private.auth.mode',
    reason,
    actorUserId: 'user-1',
    actorType: 'user',
    actorSubject: 'user-1',
    actorLabel: 'Amra Hodžić',
    diff,
    createdAt,
    hashVersion: changeLogHashVersions.v3,
    chainPartition: 'setting',
    previousHash: changeLogGenesisHash,
    hash: computeChangeLogHash({
      previousHash: changeLogGenesisHash,
      id: input.id,
      createdAt,
      chainPartition: 'setting',
      entityType: 'setting',
      entityId: 'private.auth.mode',
      reason,
      actorUserId: 'user-1',
      actorType: 'user',
      actorSubject: 'user-1',
      actorLabel: 'Amra Hodžić',
      diffDigest: computeChangeLogDiffDigest(diff, changeLogHashVersions.v3),
      requestId: input.requestId ?? null,
      causationId: null,
      idempotencyKey: null,
    }, changeLogHashVersions.v3),
    sequence: input.sequence,
    requestId: input.requestId ?? null,
    causationId: null,
    idempotencyKey: null,
    sealedAt: null,
  };
}

/** A chain of rows where each one links to the previous. */
function chain(
  rows: readonly { readonly id: string; readonly sequence: bigint | null; readonly at: string }[],
): ChangeLogChainRecord[] {
  const built: ChangeLogChainRecord[] = [];
  let previousHash = changeLogGenesisHash;
  for (const input of rows) {
    const next = row(input);
    built.push({ ...next, previousHash, hash: rehash(next, previousHash) });
    previousHash = rehash(next, previousHash);
  }
  return built;
}

function rehash(record: ChangeLogChainRecord, previousHash: string): string {
  return computeChangeLogHash({
    previousHash,
    id: record.id,
    createdAt: record.createdAt,
    chainPartition: record.chainPartition,
    entityType: record.entityType,
    entityId: record.entityId,
    reason: record.reason,
    actorUserId: record.actorUserId,
    actorType: record.actorType,
    actorSubject: record.actorSubject,
    actorLabel: record.actorLabel,
    diffDigest: computeChangeLogDiffDigest(record.diff, changeLogHashVersions.v3),
    requestId: record.requestId,
    causationId: record.causationId,
    idempotencyKey: record.idempotencyKey,
  }, changeLogHashVersions.v3);
}

describe('verifyChangeLogChain — correlation (W3.78)', () => {
  it('verifies a v3 chain and commits to the request id', () => {
    const rows = chain([
      { id: 'a', sequence: 1n, at: '2026-12-30T09:00:00.000Z' },
      { id: 'b', sequence: 2n, at: '2026-12-30T09:00:01.000Z' },
    ]);
    expect(verifyChangeLogChain({ records: rows }).ok).toBe(true);

    // Same row, different request: the content is untouched, the claim is not.
    const rewritten = [{ ...rows[0], requestId: 'req-other' }, rows[1]];
    const result = verifyChangeLogChain({ records: rewritten });
    expect(result.ok).toBe(false);
    expect(result.ok === false && result.reason).toBe('HASH_MISMATCH');
    expect(result.ok === false && result.recordId).toBe('a');
  });

  it('accepts rows written before the sequence existed, without ordering them', () => {
    const rows = chain([
      { id: 'old-1', sequence: null, at: '2026-12-30T09:00:00.000Z' },
      { id: 'old-2', sequence: null, at: '2026-12-30T09:00:01.000Z' },
    ]);
    expect(verifyChangeLogChain({ records: rows }).ok).toBe(true);
  });

  it('refuses a sequence that goes backwards inside a partition', () => {
    const rows = chain([
      { id: 'a', sequence: 5n, at: '2026-12-30T09:00:00.000Z' },
      { id: 'b', sequence: 3n, at: '2026-12-30T09:00:01.000Z' },
    ]);
    const result = verifyChangeLogChain({ records: rows });
    expect(result.ok).toBe(false);
    expect(result.ok === false && result.reason).toBe('SEQUENCE_OUT_OF_ORDER');
    expect(result.ok === false && result.recordId).toBe('b');
  });

  it('refuses two rows that claim the same place in the order', () => {
    const rows = chain([
      { id: 'a', sequence: 5n, at: '2026-12-30T09:00:00.000Z' },
      { id: 'b', sequence: 5n, at: '2026-12-30T09:00:01.000Z' },
    ]);
    expect(verifyChangeLogChain({ records: rows }).ok).toBe(false);
  });

  it('does not compare a legacy row with a sequenced one', () => {
    // A partition that straddles the migration: the old row has no sequence, and
    // the new one starting at any value is still the next row.
    const rows = chain([
      { id: 'old', sequence: null, at: '2026-12-30T09:00:00.000Z' },
      { id: 'new', sequence: 9n, at: '2026-12-30T09:00:01.000Z' },
    ]);
    expect(verifyChangeLogChain({ records: rows }).ok).toBe(true);
  });
});
