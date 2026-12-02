import type { ChangeLogPrismaClient } from './change-log.types';

/*
  W3.16 (`BA-clog-05`): a change log row is only evidence if it commits with the
  mutation it describes.

  Until now `recordChangeLog` accepted anything with `.changeLog.create`, so the
  same helper was called with a root `PrismaService` in some places and with a
  transaction client in others. Both compiled, both ran, and only one committed
  atomically: a mutation that succeeded and then failed to write its log (or wrote
  its log and then rolled the mutation back) left history that contradicts the
  state it describes.

  The rule is now enforced where it can be enforced: this module is the only way
  to obtain a `ChangeLogTransaction`, and it refuses a client that can open its own
  transaction. Prisma removes `$connect`/`$disconnect`/`$on`/`$use`/`$extends`
  from an interactive transaction client, so "can this client start a transaction
  of its own?" is a real, cheap runtime question rather than a naming convention.
*/

export const changeLogTransactionErrorCodes = {
  outsideTransaction: 'CHANGE_LOG_OUTSIDE_TRANSACTION',
} as const;

export class ChangeLogTransactionError extends Error {
  readonly code = changeLogTransactionErrorCodes.outsideTransaction;

  constructor(message = 'a change log row must be written inside the transaction that performs the mutation') {
    super(message);
    this.name = 'ChangeLogTransactionError';
  }
}

const brand = Symbol.for(`help-desk.change-log.transaction.v1`);
const branded = new WeakSet<object>();

export type ChangeLogTransaction = ChangeLogPrismaClient & { readonly [brand]: true };

/**
 * True for a root Prisma client (including the Nest `PrismaService`): it carries
 * the connection lifecycle methods that an interactive transaction client does
 * not have. A log written through such a client commits on its own.
 */
export function isRootChangeLogClient(client: unknown): boolean {
  if (client === null || typeof client !== 'object') return false;
  const candidate = client as Record<string, unknown>;
  return typeof candidate.$connect === 'function' || typeof candidate.$disconnect === 'function';
}

/**
 * Adopts a client that is *already* inside a transaction — an interactive
 * transaction callback, or a service that received one from its caller. A root
 * client is refused rather than silently accepted, which is the whole point.
 */
export function asChangeLogTransaction<T>(client: T): ChangeLogTransaction {
  if (isRootChangeLogClient(client)) {
    throw new ChangeLogTransactionError();
  }
  if (client !== null && typeof client === 'object') branded.add(client);
  // The Prisma transaction client's `create` signature is stricter than the
  // structural one this module writes against; the cast is the boundary, the
  // runtime check above is the guarantee.
  return client as unknown as ChangeLogTransaction;
}

export function isChangeLogTransaction(client: unknown): boolean {
  return client !== null && typeof client === 'object' && branded.has(client);
}

/** Minimal shape of the root client needed to open a transaction. */
type TransactionOpener = {
  $transaction<T>(callback: (client: unknown) => Promise<T>): Promise<T>;
};

/**
 * The one way to run work that must commit with its change log.
 *
 * - A root client opens the transaction.
 * - A client that is *already* a transaction is adopted instead of being wrapped:
 *   calling `$transaction` on a transaction client would start a second, separate
 *   transaction, which is the bug wearing a different hat.
 *
 * Either way the callback gets a branded client and the log cannot commit before
 * or after the mutation it describes.
 */
export async function withChangeLog<T>(
  client: unknown,
  callback: (transaction: ChangeLogTransaction) => Promise<T>,
): Promise<T> {
  if (!isRootChangeLogClient(client)) return callback(asChangeLogTransaction(client));
  const opener = client as TransactionOpener;
  return opener.$transaction(async (transaction) => callback(asChangeLogTransaction(transaction)));
}
