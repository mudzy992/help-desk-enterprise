import { createHash } from 'node:crypto';
import { changeLogErrorCodes } from './change-log.constants';
import { ChangeLogError } from './change-log.error';

/*
  W3.72 (`BA-clog-08`): the checkpoints that make "purged by policy" and "deleted
  by someone" two different answers.

  Verification walks a chain from its beginning. Once retention or an archive step
  removes older rows, "the chain does not start at the genesis digest" would be
  reported as tampering for every installation that ever cleaned up — the alarm
  would be wrong, and a wrong alarm is how a real one gets ignored.

  A checkpoint therefore publishes, per partition, the head *and the row that
  head belongs to*. The head alone is not enough: it says where the chain
  continues, but not which rows are already covered, so the reader would verify a
  prefix against a start it does not belong to and invent a break at the first
  row.
*/

export type ChangeLogCheckpointHead = {
  /** Hash of the last covered row of this partition. */
  readonly hash: string;
  /** Its `createdAt`, ISO-8601, so coverage can be compared across restarts. */
  readonly throughCreatedAt: string;
  /** Its id, the tie-break when two rows share a millisecond. */
  readonly throughId: string;
};

export type ChangeLogCheckpoint = {
  readonly createdAt: Date;
  readonly rowCount: number;
  readonly partitionHeads: Readonly<Record<string, ChangeLogCheckpointHead>>;
  /** SHA-256 of the canonical head map; two checkpoints over the same heads agree. */
  readonly headsDigest: string;
  readonly note?: string;
};

const hashPattern = /^[0-9a-f]{64}$/u;

/** Sorted keys, `JSON.stringify` of the pairs: the digest must not depend on map order. */
export function computeChangeLogHeadsDigest(
  heads: Readonly<Record<string, ChangeLogCheckpointHead>>,
): string {
  const canonical = Object.keys(heads)
    .sort((left, right) => left.localeCompare(right))
    .map((partition) => [
      partition,
      heads[partition].hash,
      heads[partition].throughCreatedAt,
      heads[partition].throughId,
    ]);
  return createHash('sha256').update(JSON.stringify(canonical), 'utf8').digest('hex');
}

export function buildChangeLogCheckpoint(input: {
  readonly partitionHeads: Readonly<Record<string, ChangeLogCheckpointHead>>;
  readonly rowCount: number;
  readonly note?: string;
  readonly createdAt?: Date;
}): ChangeLogCheckpoint {
  const partitionHeads = Object.fromEntries(
    Object.keys(input.partitionHeads)
      .sort((left, right) => left.localeCompare(right))
      .map((partition) => [
        partition,
        {
          hash: input.partitionHeads[partition].hash,
          throughCreatedAt: input.partitionHeads[partition].throughCreatedAt,
          throughId: input.partitionHeads[partition].throughId,
        },
      ]),
  );
  return {
    createdAt: input.createdAt ?? new Date(),
    rowCount: input.rowCount,
    partitionHeads,
    headsDigest: computeChangeLogHeadsDigest(partitionHeads),
    ...(input.note === undefined ? {} : { note: input.note }),
  };
}

/**
 * Reads the stored JSON back. A checkpoint that cannot be read is refused rather
 * than treated as empty: an empty start silently turns every row into a genesis
 * link, i.e. it verifies a chain that never existed.
 */
export function readChangeLogCheckpointHeads(
  value: unknown,
): Record<string, ChangeLogCheckpointHead> {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) {
    throw new ChangeLogError(
      changeLogErrorCodes.chainRecordInvalid,
      'checkpoint partitionHeads is not a partition -> head map',
    );
  }
  const heads: Record<string, ChangeLogCheckpointHead> = {};
  for (const [partition, raw] of Object.entries(value as Record<string, unknown>)) {
    if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) {
      throw new ChangeLogError(
        changeLogErrorCodes.chainRecordInvalid,
        `checkpoint head for ${partition} is not a head object`,
      );
    }
    const head = raw as Record<string, unknown>;
    if (typeof head.hash !== 'string' || !hashPattern.test(head.hash)) {
      throw new ChangeLogError(
        changeLogErrorCodes.chainRecordInvalid,
        `checkpoint head for ${partition} is not a sha256 digest`,
      );
    }
    if (typeof head.throughCreatedAt !== 'string' || Number.isNaN(Date.parse(head.throughCreatedAt))) {
      throw new ChangeLogError(
        changeLogErrorCodes.chainRecordInvalid,
        `checkpoint boundary for ${partition} is not a timestamp`,
      );
    }
    if (typeof head.throughId !== 'string' || head.throughId.length === 0) {
      throw new ChangeLogError(
        changeLogErrorCodes.chainRecordInvalid,
        `checkpoint boundary for ${partition} has no row id`,
      );
    }
    heads[partition] = {
      hash: head.hash,
      throughCreatedAt: head.throughCreatedAt,
      throughId: head.throughId,
    };
  }
  return heads;
}

/** The start the verifier needs: partition -> hash, boundaries stripped. */
export function checkpointStartHeads(
  heads: Readonly<Record<string, ChangeLogCheckpointHead>>,
): Record<string, string> {
  return Object.fromEntries(
    Object.keys(heads).map((partition) => [partition, heads[partition].hash]),
  );
}

/**
 * True when a row is already covered by the checkpoint — that is, when it is not
 * newer than the published head of its partition. Coverage is compared the same
 * way the chain is ordered: timestamp, then id.
 */
export function isCoveredByCheckpoint(
  row: {
    readonly chainPartition: string;
    readonly createdAt: Date;
    readonly id: string;
  },
  heads: Readonly<Record<string, ChangeLogCheckpointHead>>,
): boolean {
  const boundary = heads[row.chainPartition];
  if (boundary === undefined) return false;
  const boundaryTime = Date.parse(boundary.throughCreatedAt);
  const rowTime = row.createdAt.getTime();
  if (rowTime !== boundaryTime) return rowTime < boundaryTime;
  return row.id.localeCompare(boundary.throughId) <= 0;
}
