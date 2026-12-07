import { computeChangeLogDiffDigest, computeChangeLogHash, changeLogHashVersions } from './compute-change-log-hash';
import { changeLogGenesisHash } from './change-log.constants';
import type { JsonValue } from './change-log.types';

/*
  W3.72 (`BA-clog-08`): what "the history is intact" means, in code.

  The verifier walks a partition in chain order and asks three questions of every
  row: does it link to the row before it, does its own content still produce the
  hash it carries, and does it come after the last row that carries a hash at all.
  A single mismatch answers all three at once — the point of a chain is that one
  edited row invalidates every later one, so verification reports the *first* break
  and stops claiming anything after it.

  Rows written before the chain existed (`hashVersion = 0`) are not failures and
  are not successes: they are counted separately, because the honest statement
  about them is "unprovable", not "fine".
*/

export type ChangeLogChainRecord = {
  readonly id: string;
  readonly entityType: string;
  readonly entityId: string;
  readonly reason: string;
  readonly actorUserId: string | null;
  readonly diff: JsonValue;
  readonly createdAt: Date;
  readonly hashVersion: number;
  readonly chainPartition: string;
  readonly previousHash: string | null;
  readonly hash: string | null;
  /** W3.72: rewritten by a named maintenance session; content is not re-checkable. */
  readonly sealedAt?: Date | null;
};

export type ChangeLogChainStart = {
  /** Partition -> hash the chain is expected to continue from. */
  readonly partitionHeads: Readonly<Record<string, string>>;
  readonly checkpointId?: string;
};

export type ChangeLogChainFailureReason =
  /** The row does not point at the current head of its partition. */
  | 'LINK_MISMATCH'
  /** The row's own content no longer produces the hash it stores. */
  | 'HASH_MISMATCH'
  /** A pre-chain row appears after hashed rows: ordering itself was edited. */
  | 'LEGACY_AFTER_CHAIN';

export type ChangeLogChainVerification =
  | {
      readonly ok: true;
      readonly checked: number;
      readonly legacy: number;
      readonly sealed: number;
      readonly partitions: number;
      readonly heads: Readonly<Record<string, string>>;
    }
  | {
      readonly ok: false;
      readonly checked: number;
      readonly legacy: number;
      readonly sealed: number;
      readonly partitions: number;
      readonly heads: Readonly<Record<string, string>>;
      readonly reason: ChangeLogChainFailureReason;
      readonly recordId: string;
      readonly partition: string;
      readonly position: number;
      readonly expectedHash?: string;
      readonly actualHash?: string;
    };

function chainOrder(left: ChangeLogChainRecord, right: ChangeLogChainRecord): number {
  if (left.chainPartition !== right.chainPartition) {
    return left.chainPartition.localeCompare(right.chainPartition);
  }
  const byTime = left.createdAt.getTime() - right.createdAt.getTime();
  return byTime !== 0 ? byTime : left.id.localeCompare(right.id);
}

function isLegacy(record: ChangeLogChainRecord): boolean {
  return (
    record.hashVersion === changeLogHashVersions.legacy ||
    record.hash === null ||
    record.previousHash === null
  );
}

export function verifyChangeLogChain(input: {
  readonly records: readonly ChangeLogChainRecord[];
  readonly start?: ChangeLogChainStart | null;
}): ChangeLogChainVerification {
  const ordered = [...input.records].sort(chainOrder);
  const heads: Record<string, string> = { ...(input.start?.partitionHeads ?? {}) };
  const started = new Set<string>();
  let checked = 0;
  let legacy = 0;
  let sealed = 0;

  for (const [position, record] of ordered.entries()) {
    const partition = record.chainPartition;
    if (isLegacy(record)) {
      // A pre-chain row may only live before the partition's first hashed row.
      if (started.has(partition)) {
        return {
          ok: false,
          checked,
          legacy,
          sealed,
          partitions: startSize(heads, ordered),
          heads,
          reason: 'LEGACY_AFTER_CHAIN',
          recordId: record.id,
          partition,
          position,
        };
      }
      legacy += 1;
      continue;
    }
    started.add(partition);
    const expectedPrevious = heads[partition] ?? changeLogGenesisHash;
    const hash = record.hash as string;
    if (record.previousHash !== expectedPrevious) {
      return {
        ok: false,
        checked,
        legacy,
        sealed,
        partitions: startSize(heads, ordered),
        heads,
        reason: 'LINK_MISMATCH',
        recordId: record.id,
        partition,
        position,
        expectedHash: expectedPrevious,
        actualHash: record.previousHash ?? '',
      };
    }
    /*
      A sealed row was rewritten on purpose (a subject was erased, a value outlived
      its policy). Its own hash cannot be recomputed — the content that produced it
      is gone — so the link is verified and the content is counted, not claimed.
    */
    if (record.sealedAt !== null && record.sealedAt !== undefined) {
      sealed += 1;
      heads[partition] = hash;
      checked += 1;
      continue;
    }
    const expectedHash = computeChangeLogHash({
      previousHash: expectedPrevious,
      id: record.id,
      createdAt: record.createdAt,
      chainPartition: partition,
      entityType: record.entityType,
      entityId: record.entityId,
      reason: record.reason,
      actorUserId: record.actorUserId,
      diffDigest: computeChangeLogDiffDigest(record.diff),
    });
    if (hash !== expectedHash) {
      return {
        ok: false,
        checked,
        legacy,
        sealed,
        partitions: startSize(heads, ordered),
        heads,
        reason: 'HASH_MISMATCH',
        recordId: record.id,
        partition,
        position,
        expectedHash,
        actualHash: hash,
      };
    }
    heads[partition] = hash;
    checked += 1;
  }

  return {
    ok: true,
    checked,
    legacy,
    sealed,
    partitions: Object.keys(heads).length,
    heads,
  };
}

function startSize(
  heads: Readonly<Record<string, string>>,
  records: readonly ChangeLogChainRecord[],
): number {
  const partitions = new Set(records.map((record) => record.chainPartition));
  for (const partition of Object.keys(heads)) partitions.add(partition);
  return partitions.size;
}
