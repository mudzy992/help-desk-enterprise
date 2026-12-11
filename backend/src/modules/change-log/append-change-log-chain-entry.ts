import { createHash, randomUUID } from "node:crypto";
import {
  changeLogChainLockKey,
  changeLogGenesisHash,
} from "./change-log.constants";
import {
  changeLogHashVersions,
  computeChangeLogDiffDigest,
  computeChangeLogHash,
} from "./compute-change-log-hash";
import type { ChangeLogActorSnapshot } from "./change-log-actor";
import { changeLogActorSnapshot as actorSnapshotOf } from "./change-log-actor";
import {
  emptyChangeLogCorrelation,
  type ChangeLogCorrelation,
} from "./change-log-correlation";
import type { ChangeLogPrismaClient, JsonValue } from "./change-log.types";
import { changeLogNewestFirst } from "./change-log-order";

/*
  W3.72 (`BA-clog-08`): the append half of the chain.

  A link is computed from three inputs: the head of the partition, the row that is
  about to be written, and the time it is written at. Two writers that both read
  the same head would each produce a valid-looking link to it — a fork that no
  verifier can tell apart from tampering. The advisory lock below is what makes
  "the head" a fact instead of a race: it is transaction scoped, so it is released
  by the commit that writes the row it protected, and it is taken before the head
  is read.
*/

export type ChangeLogChainFields = {
  readonly id: string;
  readonly createdAt: Date;
  readonly hashVersion: (typeof changeLogHashVersions)["v4"];
  readonly chainPartition: string;
  readonly previousHash: string;
  readonly hash: string;
};

export type ChangeLogChainInput = {
  readonly entityType: string;
  readonly entityId: string;
  readonly reason: string;
  readonly diff: JsonValue;
  readonly actorUserId: string | null;
  /**
   * W3.73 (`BA-clog-09`): the attribution the row commits to. Omitted by callers
   * that only build a link (tests, replays); then the row is hashed as a system
   * snapshot with the given actor id — never with a name nobody supplied.
   */
  readonly actor?: ChangeLogActorSnapshot;
  readonly now?: Date;
  /**
   * W3.78: the correlation the row commits to. Omitted by callers that only build
   * a link (tests, replays) — then the row says `null`, it does not say "unknown".
   */
  readonly correlation?: ChangeLogCorrelation;
};

/**
 * One chain per entity type.
 *
 * A single global chain would serialise every write in the product behind one
 * advisory lock, and change-log writes happen inside business transactions —
 * ticket edits, settings, routing, SLA — so the lock would be held for as long as
 * the slowest of them. Partitioning by entity type keeps the guarantee local to
 * the rows a reader compares anyway, and the verifier still reports one head per
 * partition.
 */
export function changeLogChainPartitionOf(entityType: string): string {
  return entityType;
}

function partitionLockKeyOf(partition: string): number {
  return createHash("sha256").update(partition, "utf8").digest().readInt32BE(0);
}

export async function appendChangeLogChainEntry(
  client: ChangeLogPrismaClient,
  input: ChangeLogChainInput,
): Promise<ChangeLogChainFields> {
  const chainPartition = changeLogChainPartitionOf(input.entityType);
  await client.$executeRaw`
    SELECT pg_advisory_xact_lock(${changeLogChainLockKey}, ${partitionLockKeyOf(chainPartition)})`;
  const head = await client.changeLog.findFirst({
    where: { chainPartition, hash: { not: null } },
    orderBy: changeLogNewestFirst(),
    select: { createdAt: true, hash: true },
  });
  const previousHash = head?.hash ?? changeLogGenesisHash;
  /*
    `createdAt` is the chain's order. Two rows of one partition inside the same
    millisecond would leave the verifier guessing which came first, and a guess is
    not evidence — so the new row is at least one millisecond after its head.
  */
  const now = input.now ?? new Date();
  const createdAt = new Date(
    Math.max(now.getTime(), (head?.createdAt.getTime() ?? -1) + 1),
  );
  const id = randomUUID();
  // W3.81 (`BA-clog-17`): the digest is taken under the rule the row is written
  // under — v4 sorts by code point, not by the runtime's collation.
  const diffDigest = computeChangeLogDiffDigest(
    input.diff,
    changeLogHashVersions.v4,
  );
  const actor = input.actor ?? actorSnapshotOf(input.actorUserId, null);
  const correlation = input.correlation ?? emptyChangeLogCorrelation;
  const hash = computeChangeLogHash(
    {
      previousHash,
      id,
      createdAt,
      chainPartition,
      entityType: input.entityType,
      entityId: input.entityId,
      reason: input.reason,
      actorUserId: input.actorUserId,
      actorType: actor.actorType,
      actorSubject: actor.actorSubject,
      actorLabel: actor.actorLabel,
      diffDigest,
      requestId: correlation.requestId,
      causationId: correlation.causationId,
      idempotencyKey: correlation.idempotencyKey,
    },
    changeLogHashVersions.v4,
  );
  return {
    id,
    createdAt,
    hashVersion: changeLogHashVersions.v4,
    chainPartition,
    previousHash,
    hash,
  };
}
