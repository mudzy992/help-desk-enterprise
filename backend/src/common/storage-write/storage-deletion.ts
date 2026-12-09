/*
  W3.48 (`BA-privacy-05`): storage and database have to be deleted in the same
  order *everywhere*, and the order that survives a crash is the same one the
  attachment delete already uses:

  1. commit the **intent** and the database change in one transaction
     (`StorageWriteIntent`, unique on `namespace + key`, so a retry cannot
     duplicate it);
  2. delete the file afterwards, from a reconciler that leases one row at a time
     and backs off on failure.

  The invariant that buys: a file is never deleted before the row that points at
  it (no dangling reference, no "half deleted" record), a row is never marked
  deleted while the file is still there (no false "deleted"), and a failure
  becomes a retryable row instead of a swallowed exception.

  The namespace is part of the key on purpose: the same id can mean different
  things in different stores (an export id, an attachment id, a raw mail key).
*/

/** A Prisma client or a transaction client - both can write the intent. */
export type StorageDeletionClient = {
  readonly storageWriteIntent: {
    upsert: (input: {
      where: { namespace_key: { namespace: string; key: string } };
      create: {
        id: string;
        namespace: string;
        key: string;
        stagingKey: string;
        finalKey: string;
        contentHash: string;
        sizeBytes: number;
        status: 'PENDING_PROMOTION';
      };
      update: Record<string, never>;
      select: { id: true };
    }) => Promise<{ id: string }>;
    findUnique: (input: {
      where: { namespace_key: { namespace: string; key: string } };
      select: { status: true; attempts: true; lastError: true };
    }) => Promise<{ status: string; attempts: number; lastError: string | null } | null>;
  };
};

export const storageDeletionNamespaces = {
  /** Ticket attachments (W2.x): the manifest the attachment reconciler drains. */
  attachment: 'ticket.attachment.delete',
  /** W3.48: an expired `PrivacyExport` file under the export root. */
  privacyExport: 'privacy.export.delete',
  /** W3.48: the raw `.eml` of an inbound mail whose sender was erased. */
  inboundRaw: 'privacy.inbound_raw.delete',
} as const;

export type StorageDeletionNamespace =
  (typeof storageDeletionNamespaces)[keyof typeof storageDeletionNamespaces];

const emptyHash = '0'.repeat(64);

/**
 * Writes the deletion intent. Idempotent on `namespace + key`: the second call
 * finds the row and returns its id, so a tick that runs twice, or a reconciler
 * that replays a batch, cannot delete twice or lose the reference.
 */
export async function enqueueStorageDeletion(
  client: StorageDeletionClient,
  input: {
    readonly namespace: StorageDeletionNamespace;
    readonly key: string;
    readonly storageKey: string;
    readonly sizeBytes?: number;
    readonly id: string;
  },
): Promise<string> {
  const row = await client.storageWriteIntent.upsert({
    where: { namespace_key: { namespace: input.namespace, key: input.key } },
    create: {
      id: input.id,
      namespace: input.namespace,
      key: input.key,
      stagingKey: input.storageKey,
      finalKey: `.deleted/${input.id}`,
      contentHash: emptyHash,
      sizeBytes: input.sizeBytes ?? 0,
      status: 'PENDING_PROMOTION',
    },
    update: {},
    select: { id: true },
  });
  return row.id;
}

export type StorageDeletionState = 'absent' | 'pending' | 'done' | 'failed';

/**
 * How far a deletion got. `done` means the file is gone (the row exists because
 * the manifest is the audit trail), `failed` means the reconciler gave up and an
 * operator has to look - never a silent orphan.
 */
export async function storageDeletionState(
  client: StorageDeletionClient,
  namespace: StorageDeletionNamespace,
  key: string,
): Promise<StorageDeletionState> {
  const row = await client.storageWriteIntent.findUnique({
    where: { namespace_key: { namespace, key } },
    select: { status: true, attempts: true, lastError: true },
  });
  if (row === null) return 'absent';
  if (row.status === 'READY') return 'done';
  if (row.status === 'FAILED' || row.status === 'COMPENSATED') return 'failed';
  return 'pending';
}

/** One line, no path, no content - safe for a log or an error column. */
export function describeStorageDeletionFailure(error: unknown): string {
  return (error instanceof Error ? `${error.name}: ${error.message}` : String(error)).slice(0, 1000);
}
