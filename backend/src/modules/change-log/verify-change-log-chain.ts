import {
  computeChangeLogDiffDigest,
  computeChangeLogHash,
  changeLogHashVersions,
  type ChangeLogHashedVersion,
} from './compute-change-log-hash';
import { compareCanonicalJsonStrings } from './canonical-json-order';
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
  /** W3.73 (`BA-clog-09`): part of the v2 envelope; ignored when re-hashing v1. */
  readonly actorType?: string | null;
  readonly actorSubject?: string | null;
  readonly actorLabel?: string | null;
  readonly diff: JsonValue;
  readonly createdAt: Date;
  readonly hashVersion: number;
  readonly chainPartition: string;
  readonly previousHash: string | null;
  readonly hash: string | null;
  /** W3.72: rewritten by a named maintenance session; content is not re-checkable. */
  readonly sealedAt?: Date | null;
  /** W3.78 (`BA-clog-14`): the total order; `null` for rows written before it. */
  readonly sequence?: bigint | null;
  /** W3.78: part of the v3 envelope; ignored when re-hashing a v1/v2 row. */
  readonly requestId?: string | null;
  readonly causationId?: string | null;
  readonly idempotencyKey?: string | null;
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
  | 'LEGACY_AFTER_CHAIN'
  /**
   * W3.78 (`BA-clog-14`): the total order disagrees with the chain order inside a
   * partition. The chain says which row came first; a sequence that says otherwise
   * means one of the two was rewritten.
   */
  | 'SEQUENCE_OUT_OF_ORDER';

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
  /*
    W3.81 (`BA-clog-17`): the tie-breaks use the explicit code-point order for the same
    reason the keys do — `localeCompare` answers differently on different ICU builds,
    and "which row came first" must not depend on the container that asks.
  */
  if (left.chainPartition !== right.chainPartition) {
    return compareCanonicalJsonStrings(left.chainPartition, right.chainPartition);
  }
  const byTime = left.createdAt.getTime() - right.createdAt.getTime();
  return byTime !== 0 ? byTime : compareCanonicalJsonStrings(left.id, right.id);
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
  const lastSequence = new Map<string, bigint>();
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
    /* W3.78: order is checked where the database can prove it — the sequence must
       increase along the chain. Rows written before it existed have none and are
       not asked for one. */
    if (record.sequence !== null && record.sequence !== undefined) {
      const previousSequence = lastSequence.get(partition);
      if (previousSequence !== undefined && record.sequence <= previousSequence) {
        return {
          ok: false,
          checked,
          legacy,
          sealed,
          partitions: startSize(heads, ordered),
          heads,
          reason: 'SEQUENCE_OUT_OF_ORDER',
          recordId: record.id,
          partition,
          position,
        };
      }
      lastSequence.set(partition, record.sequence);
    }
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
    /*
      W3.73 (`BA-clog-09`): the envelope a row was written under is stated by the
      row (`hashVersion`). v2 rows commit to the actor snapshot as well, so a
      re-attributed row stops verifying; v1 rows written before the snapshot
      existed are still checked with the envelope they actually used. An unknown
      version is not read as either — it is a break, because "I do not know how
      to check this" must not be reported as "this is intact".
    */
    const hashedVersion = hashedVersionOf(record);
    if (hashedVersion === null) {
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
        expectedHash: undefined,
        actualHash: hash,
      };
    }
    const expectedHash = computeChangeLogHash(
      {
        previousHash: expectedPrevious,
        id: record.id,
        createdAt: record.createdAt,
        chainPartition: partition,
        entityType: record.entityType,
        entityId: record.entityId,
        reason: record.reason,
        actorUserId: record.actorUserId,
        actorType: record.actorType ?? null,
        actorSubject: record.actorSubject ?? null,
        actorLabel: record.actorLabel ?? null,
        /* W3.81 (`BA-clog-17`): the digest rule follows the row's version, so a v3
           row keeps verifying under the collation order it was written with. */
        diffDigest: computeChangeLogDiffDigest(record.diff, hashedVersion),
        requestId: record.requestId ?? null,
        causationId: record.causationId ?? null,
        idempotencyKey: record.idempotencyKey ?? null,
      },
      hashedVersion,
    );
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

function hashedVersionOf(record: ChangeLogChainRecord): ChangeLogHashedVersion | null {
  if (record.hashVersion === changeLogHashVersions.v1) return changeLogHashVersions.v1;
  if (record.hashVersion === changeLogHashVersions.v2) return changeLogHashVersions.v2;
  if (record.hashVersion === changeLogHashVersions.v3) return changeLogHashVersions.v3;
  if (record.hashVersion === changeLogHashVersions.v4) return changeLogHashVersions.v4;
  return null;
}

function startSize(
  heads: Readonly<Record<string, string>>,
  records: readonly ChangeLogChainRecord[],
): number {
  const partitions = new Set(records.map((record) => record.chainPartition));
  for (const partition of Object.keys(heads)) partitions.add(partition);
  return partitions.size;
}
