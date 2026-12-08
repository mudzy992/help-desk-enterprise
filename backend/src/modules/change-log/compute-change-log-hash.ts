import { createHash } from 'node:crypto';
import { canonicalizeJson } from './canonicalize-json';
import type { JsonValue } from './change-log.types';

/*
  W3.72 (`BA-clog-08`): one row, one hash, one link.

  `ChangeLog` had no chain, no previous hash and no checkpoint, so a compromised
  application credential — or a bug — could rewrite history and leave no trace.
  The row was evidence only because nobody had changed it yet.

  The envelope below is what a row *is*: its identity, its subject, its reason,
  its actor, the digest of its diff, and the hash of the row before it. Any later
  edit to any of those fields produces a hash that no longer verifies, and every
  row after it stops linking.

  The diff is committed as a digest rather than verbatim for two reasons: the
  envelope stays small even when the diff carries a whole snapshot, and the
  digest survives canonicalization (key order never decides the hash).
*/

export const changeLogHashVersions = {
  /** Written before the chain existed. Unprovable by design, and reported as such. */
  legacy: 0,
  /** sha256 over the v1 envelope: the row without an actor snapshot. */
  v1: 1,
  /**
   * W3.73 (`BA-clog-09`): v2 adds the actor snapshot (`actorType`,
   * `actorSubject`, `actorLabel`). Without them the attribution columns would be
   * the one part of a row that the chain does not cover, and a row could be
   * re-attributed while still verifying.
   */
  v2: 2,
  /**
   * W3.78 (`BA-clog-14`): v3 adds the correlation ids — `requestId`,
   * `causationId`, `idempotencyKey`.
   *
   * They are in the envelope because they are part of what the row claims: a
   * rewritten request id would point the trail at the wrong request while the
   * content stayed intact, and a rewritten idempotency key would let a replay look
   * like a different operation.
   *
   * `sequence` is deliberately **not** here: the database assigns it at insert, so
   * it does not exist when the hash is computed. Order is still evidence, just
   * checked where it can be — the verifier requires the sequence to increase within
   * a partition (`SEQUENCE_OUT_OF_ORDER`), and the append-only trigger makes
   * renumbering a row an operation somebody has to name.
   */
  v3: 3,
} as const;

export type ChangeLogHashVersion =
  (typeof changeLogHashVersions)[keyof typeof changeLogHashVersions];

export type ChangeLogHashInput = {
  readonly previousHash: string;
  readonly id: string;
  readonly createdAt: Date;
  readonly chainPartition: string;
  readonly entityType: string;
  readonly entityId: string;
  readonly reason: string;
  readonly actorUserId: string | null;
  /** W3.73: ignored by the v1 payload, committed to by the v2 payload. */
  readonly actorType?: string | null;
  readonly actorSubject?: string | null;
  readonly actorLabel?: string | null;
  readonly diffDigest: string;
  readonly requestId?: string | null;
  readonly causationId?: string | null;
  readonly idempotencyKey?: string | null;
};

/** Only the two real envelopes; a row cannot be hashed as "legacy". */
export type ChangeLogHashedVersion =
  | (typeof changeLogHashVersions)['v1']
  | (typeof changeLogHashVersions)['v2']
  | (typeof changeLogHashVersions)['v3'];

/**
 * SHA-256 of the canonical diff. `canonicalizeJson` sorts keys, so the same
 * change written with a different key order has the same digest — otherwise the
 * hash would follow JSON insertion order instead of the data.
 */
export function computeChangeLogDiffDigest(diff: JsonValue): string {
  return createHash('sha256')
    .update(JSON.stringify(canonicalizeJson(diff)), 'utf8')
    .digest('hex');
}

/**
 * The exact bytes that are hashed. Exported because the verifier has to rebuild
 * them from a stored row: two builders would drift, one builder cannot.
 */
export function buildChangeLogHashPayload(
  version: ChangeLogHashedVersion,
  input: ChangeLogHashInput,
): string {
  const base = {
    v: version,
    prev: input.previousHash,
    id: input.id,
    at: input.createdAt.toISOString(),
    partition: input.chainPartition,
    entityType: input.entityType,
    entityId: input.entityId,
    reason: input.reason,
    actorUserId: input.actorUserId,
    diff: input.diffDigest,
  };
  /*
    v2 is the v1 object plus the snapshot keys, appended in a fixed order, so a
    verifier reads either envelope through the same builder. Which one a row was
    written under is stated inside the payload (`v`), not inferred from whether
    the snapshot columns happen to be empty: a v2 row whose actor has no label
    must still verify as v2.
  */
  if (version === changeLogHashVersions.v1) {
    return JSON.stringify(base);
  }
  const withActor = {
    ...base,
    actorType: input.actorType ?? null,
    actorSubject: input.actorSubject ?? null,
    actorLabel: input.actorLabel ?? null,
  };
  if (version === changeLogHashVersions.v2) {
    return JSON.stringify(withActor);
  }
  return JSON.stringify({
    ...withActor,
    requestId: input.requestId ?? null,
    causationId: input.causationId ?? null,
    idempotencyKey: input.idempotencyKey ?? null,
  });
}

/**
 * The default is the version the writer writes now. A caller that re-hashes a
 * stored row must pass the row's own `hashVersion` instead — the verifier does.
 */
export function computeChangeLogHash(
  input: ChangeLogHashInput,
  version: ChangeLogHashedVersion = changeLogHashVersions.v3,
): string {
  return createHash('sha256')
    .update(buildChangeLogHashPayload(version, input), 'utf8')
    .digest('hex');
}
