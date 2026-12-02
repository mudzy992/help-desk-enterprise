import { createHash } from 'node:crypto';

/*
  W3.15 (`BA-privacy-04`): the audit chain records an epoch every time a redaction
  rewrites it.

  A redacted row commits `redactedAt` and a new `metadataDigest` into its hash, so
  the row — and, through `previousHash`, every later row of its partition — gets a
  new hash. The rewrite is legitimate, but until it is itself an append-only
  record it is indistinguishable from somebody re-deriving the chain after editing
  history: both produce a chain that verifies perfectly on its own.

  This module keeps the record: what the heads were, what they became, and every
  row that changed with the hash it carried before. Verification then asks two
  questions the old code could not answer — is every redacted row covered, and is
  every recorded rewrite still the truth.
*/

export const auditChainEpochKinds = {
  redaction: 'REDACTION',
} as const;

export type AuditChainHeads = Readonly<Record<string, string>>;

/** How long a rewrite may stay outside the external anchor before it is a finding. */
export const auditEpochAnchorGraceMs = 15 * 60_000;

/**
 * Canonical digest of the per-partition heads. Sorted by partition, no JSON
 * formatting in the way: the same map always hashes the same, and the anchor
 * signs this value rather than the map.
 */
export function auditChainHeadsDigest(heads: AuditChainHeads): string {
  const canonical = Object.keys(heads)
    .sort()
    .map((partition) => `${partition}:${heads[partition]}`)
    .join('\n');
  return createHash('sha256').update(canonical).digest('hex');
}

export type AuditChainEpochEntryInput = {
  readonly rowId: string;
  readonly ordinal: number;
  readonly previousHash: string | null;
  readonly previousRowHash: string;
  readonly hashVersion: number;
  readonly previousRedactedAt: Date | null;
};

export type AuditChainEpochInput = {
  readonly kind: string;
  readonly erasureId: string | null;
  readonly actorUserId: string | null;
  readonly redactedCount: number;
  readonly sealedCount: number;
  readonly preHeads: AuditChainHeads;
  readonly postHeads: AuditChainHeads;
  readonly firstRowId: string;
  readonly lastRowId: string;
  readonly entries: readonly AuditChainEpochEntryInput[];
};

/** Minimal write surface, so the redaction can be exercised without a database. */
export type AuditChainEpochWriteClient = {
  auditChainEpoch: {
    create(input: {
      data: {
        kind: string;
        erasureId: string | null;
        actorUserId: string | null;
        redactedCount: number;
        sealedCount: number;
        preHeads: unknown;
        postHeads: unknown;
        preHeadsDigest: string;
        postHeadsDigest: string;
        firstRowId: string;
        lastRowId: string;
      };
      select: { id: true; sequence: true };
    }): Promise<{ id: string; sequence: number }>;
  };
  auditChainEpochEntry: {
    createMany(input: {
      data: readonly {
        epochId: string;
        rowId: string;
        ordinal: number;
        previousHash: string | null;
        previousRowHash: string;
        hashVersion: number;
        previousRedactedAt: Date | null;
      }[];
    }): Promise<unknown>;
  };
};

const entryChunk = 500;

/**
 * Records the rewrite. Called inside the redaction transaction, so a crash leaves
 * neither rewritten hashes nor an epoch — never a rewrite without its record.
 */
export async function insertAuditChainEpoch(
  client: AuditChainEpochWriteClient,
  input: AuditChainEpochInput,
): Promise<{ readonly id: string; readonly sequence: number }> {
  const epoch = await client.auditChainEpoch.create({
    data: {
      kind: input.kind,
      erasureId: input.erasureId,
      actorUserId: input.actorUserId,
      redactedCount: input.redactedCount,
      sealedCount: input.sealedCount,
      preHeads: input.preHeads,
      postHeads: input.postHeads,
      preHeadsDigest: auditChainHeadsDigest(input.preHeads),
      postHeadsDigest: auditChainHeadsDigest(input.postHeads),
      firstRowId: input.firstRowId,
      lastRowId: input.lastRowId,
    },
    select: { id: true, sequence: true },
  });
  for (let offset = 0; offset < input.entries.length; offset += entryChunk) {
    await client.auditChainEpochEntry.createMany({
      data: input.entries.slice(offset, offset + entryChunk).map((entry) => ({
        epochId: epoch.id,
        rowId: entry.rowId,
        ordinal: entry.ordinal,
        previousHash: entry.previousHash,
        previousRowHash: entry.previousRowHash,
        hashVersion: entry.hashVersion,
        previousRedactedAt: entry.previousRedactedAt,
      })),
    });
  }
  return epoch;
}

export type AuditChainEpochRecord = {
  readonly id: string;
  readonly sequence: number;
  readonly kind: string;
  readonly erasureId: string | null;
  readonly actorUserId: string | null;
  readonly redactedCount: number;
  readonly sealedCount: number;
  readonly preHeads: AuditChainHeads;
  readonly postHeads: AuditChainHeads;
  readonly preHeadsDigest: string;
  readonly postHeadsDigest: string;
  readonly createdAt: Date;
  readonly anchoredAt: Date | null;
  readonly entries: readonly {
    readonly rowId: string;
    readonly ordinal: number;
    readonly previousRowHash: string;
  }[];
};

export type AuditRedactionEpochFailureReason =
  | 'EPOCH_DIGEST_MISMATCH'
  | 'EPOCH_ORDER_BROKEN'
  | 'EPOCH_COUNT_MISMATCH'
  | 'ENTRY_ROW_MISSING'
  | 'ENTRY_WITHOUT_REDACTION'
  | 'UNCOVERED_REDACTION'
  | 'EPOCH_UNANCHORED';

export type AuditRedactionEpochVerification =
  | {
      readonly ok: true;
      readonly epochs: number;
      readonly redactedRows: number;
      readonly purgedRows: number;
      readonly unanchoredEpochs: number | null;
    }
  | {
      readonly ok: false;
      readonly reason: AuditRedactionEpochFailureReason;
      readonly epochId: string | null;
      readonly rowId: string | null;
      readonly detail: string;
    };

function failure(
  reason: AuditRedactionEpochFailureReason,
  detail: string,
  epochId: string | null = null,
  rowId: string | null = null,
): AuditRedactionEpochVerification {
  return { ok: false, reason, epochId, rowId, detail };
}

/**
 * Answers, from the database alone: is every redacted row covered by an epoch,
 * does every covered row still carry `redactedAt`, and are the recorded head maps
 * still the head maps the epochs signed.
 *
 * `purgedThroughId` is the retention checkpoint: rows below it were deleted by
 * policy, so an epoch entry pointing at one of them is expected rather than a
 * finding. Anything above it that vanished is a deletion nobody recorded.
 */
export function evaluateAuditRedactionEpochs(input: {
  readonly epochs: readonly AuditChainEpochRecord[];
  readonly rows: readonly { readonly id: string; readonly redactedAt: Date | null }[];
  readonly redactedRowIds: readonly string[];
  readonly purgedThroughId?: string | null;
  readonly anchorEnabled?: boolean;
  readonly now?: Date;
  readonly anchorGraceMs?: number;
}): AuditRedactionEpochVerification {
  const rowsById = new Map(input.rows.map((row) => [row.id, row]));
  const covered = new Set<string>();
  const purgedThroughId = input.purgedThroughId ?? null;
  let purgedRows = 0;

  for (const epoch of input.epochs) {
    if (auditChainHeadsDigest(epoch.preHeads) !== epoch.preHeadsDigest) {
      return failure('EPOCH_DIGEST_MISMATCH', `epoch ${epoch.sequence} pre-head map no longer matches its digest`, epoch.id);
    }
    if (auditChainHeadsDigest(epoch.postHeads) !== epoch.postHeadsDigest) {
      return failure('EPOCH_DIGEST_MISMATCH', `epoch ${epoch.sequence} post-head map no longer matches its digest`, epoch.id);
    }
    const ordinals = epoch.entries.map((entry) => entry.ordinal);
    const ordered = ordinals.every((ordinal, index) => ordinal === index);
    if (!ordered) return failure('EPOCH_ORDER_BROKEN', `epoch ${epoch.sequence} has a gap in ordinals`, epoch.id);
    if (epoch.entries.length !== epoch.redactedCount) {
      return failure(
        'EPOCH_COUNT_MISMATCH',
        `epoch ${epoch.sequence} recorded ${epoch.entries.length} entries for ${epoch.redactedCount} redacted rows`,
        epoch.id,
      );
    }
    for (const entry of epoch.entries) {
      covered.add(entry.rowId);
      const row = rowsById.get(entry.rowId);
      if (row === undefined) {
        if (purgedThroughId !== null && entry.rowId <= purgedThroughId) {
          purgedRows += 1;
          continue;
        }
        return failure('ENTRY_ROW_MISSING', `row ${entry.rowId} recorded in the epoch no longer exists`, epoch.id, entry.rowId);
      }
      if (row.redactedAt === null) {
        return failure(
          'ENTRY_WITHOUT_REDACTION',
          `row ${entry.rowId} was redacted by epoch ${epoch.sequence} but now claims it was not`,
          epoch.id,
          entry.rowId,
        );
      }
    }
  }

  for (const rowId of input.redactedRowIds) {
    if (!covered.has(rowId)) {
      return failure('UNCOVERED_REDACTION', `row ${rowId} is redacted but no epoch records the rewrite`, null, rowId);
    }
  }

  const now = input.now ?? new Date();
  const anchorGraceMs = input.anchorGraceMs ?? auditEpochAnchorGraceMs;
  const unanchored = input.anchorEnabled === false
    ? null
    : input.epochs.filter(
        (epoch) => epoch.anchoredAt === null && now.getTime() - epoch.createdAt.getTime() > anchorGraceMs,
      ).length;
  if (unanchored !== null && unanchored > 0) {
    return failure(
      'EPOCH_UNANCHORED',
      `${unanchored} chain epoch(s) are older than the anchor grace window and were never anchored`,
      null,
    );
  }

  return {
    ok: true,
    epochs: input.epochs.length,
    redactedRows: input.redactedRowIds.length,
    purgedRows,
    unanchoredEpochs: unanchored,
  };
}

export type AuditChainEpochReadClient = {
  auditChainEpoch: {
    findMany(args?: object): Promise<readonly {
      id: string;
      sequence: number;
      kind: string;
      erasureId: string | null;
      actorUserId: string | null;
      redactedCount: number;
      sealedCount: number;
      preHeads: unknown;
      postHeads: unknown;
      preHeadsDigest: string;
      postHeadsDigest: string;
      createdAt: Date;
      anchoredAt: Date | null;
      entries: readonly { rowId: string; ordinal: number; previousRowHash: string }[];
    }[]>;
  };
  auditLog: {
    findMany(args?: object): Promise<readonly { id: string; redactedAt: Date | null }[]>;
  };
  auditChainCheckpoint: {
    findFirst(args?: object): Promise<{ throughId: string } | null>;
  };
};

function asHeads(value: unknown): AuditChainHeads {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return {};
  return Object.fromEntries(
    Object.entries(value).filter((entry): entry is [string, string] => typeof entry[1] === 'string'),
  );
}

const readChunk = 1_000;

/**
 * Reads the epochs and the rows they cover, then evaluates them. Called from the
 * audit verify endpoint, so a rewrite that was not recorded — or a redaction
 * somebody quietly undid — fails verification instead of passing as a valid chain.
 */
export async function verifyAuditRedactionEpochs(
  client: AuditChainEpochReadClient,
  input: {
    readonly anchorEnabled?: boolean;
    readonly now?: Date;
    readonly anchorGraceMs?: number;
  } = {},
): Promise<AuditRedactionEpochVerification> {
  const epochs = (await client.auditChainEpoch.findMany({
    orderBy: { sequence: 'asc' },
    select: {
      id: true,
      sequence: true,
      kind: true,
      erasureId: true,
      actorUserId: true,
      redactedCount: true,
      sealedCount: true,
      preHeads: true,
      postHeads: true,
      preHeadsDigest: true,
      postHeadsDigest: true,
      createdAt: true,
      anchoredAt: true,
      entries: { orderBy: { ordinal: 'asc' }, select: { rowId: true, ordinal: true, previousRowHash: true } },
    },
  })) as readonly AuditChainEpochRecord[];

  const redactedRows = await client.auditLog.findMany({
    where: { redactedAt: { not: null } },
    select: { id: true },
  });
  const redactedRowIds = redactedRows.map((row) => row.id);
  if (epochs.length === 0) {
    if (redactedRowIds.length === 0) {
      return { ok: true, epochs: 0, redactedRows: 0, purgedRows: 0, unanchoredEpochs: 0 };
    }
    return failure(
      'UNCOVERED_REDACTION',
      `${redactedRowIds.length} redacted row(s) exist but no chain epoch records a rewrite`,
      null,
      redactedRowIds[0] ?? null,
    );
  }

  const entryRowIds = [...new Set(epochs.flatMap((epoch) => epoch.entries.map((entry) => entry.rowId)))];
  const rows: { id: string; redactedAt: Date | null }[] = [];
  for (let offset = 0; offset < entryRowIds.length; offset += readChunk) {
    const chunk = entryRowIds.slice(offset, offset + readChunk);
    rows.push(
      ...(await client.auditLog.findMany({
        where: { id: { in: chunk } },
        select: { id: true, redactedAt: true },
      })),
    );
  }
  const checkpoint = await client.auditChainCheckpoint.findFirst({
    orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
    select: { throughId: true },
  });

  return evaluateAuditRedactionEpochs({
    epochs: epochs.map((epoch) => ({ ...epoch, preHeads: asHeads(epoch.preHeads), postHeads: asHeads(epoch.postHeads) })),
    rows,
    redactedRowIds,
    purgedThroughId: checkpoint?.throughId ?? null,
    anchorEnabled: input.anchorEnabled,
    now: input.now,
    anchorGraceMs: input.anchorGraceMs,
  });
}
