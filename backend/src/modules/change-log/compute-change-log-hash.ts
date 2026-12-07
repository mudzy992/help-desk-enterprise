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
  /** sha256 over the v1 envelope. */
  v1: 1,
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
  readonly diffDigest: string;
};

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
export function buildChangeLogHashPayload(input: ChangeLogHashInput): string {
  return JSON.stringify({
    v: changeLogHashVersions.v1,
    prev: input.previousHash,
    id: input.id,
    at: input.createdAt.toISOString(),
    partition: input.chainPartition,
    entityType: input.entityType,
    entityId: input.entityId,
    reason: input.reason,
    actorUserId: input.actorUserId,
    diff: input.diffDigest,
  });
}

export function computeChangeLogHash(input: ChangeLogHashInput): string {
  return createHash('sha256')
    .update(buildChangeLogHashPayload(input), 'utf8')
    .digest('hex');
}
