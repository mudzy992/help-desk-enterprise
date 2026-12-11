/*
  W3.83 (`BA-clog-19`): an order that can tie is not an order.

  `createdAt` is not unique. Two rows can share a millisecond — a batch write, two
  partitions recorded in one transaction, an import — and `ORDER BY "createdAt"`
  then leaves the *database* to decide which one comes first. That is not a
  property of the data: it can change between two identical queries (a different
  plan, a vacuum, a replica), which is enough to make a cursor page skip a row,
  show one twice, or make "the latest checkpoint" name two different checkpoints in
  two different processes.

  The fix is not a new idea — `W3.74` already ordered pages by
  `(createdAt, id)` — it is that the idea lived in six copies. Copies drift, and one
  had: `purgeSealedChangeLogs` asked for the latest checkpoint by `createdAt` alone
  while the CLI asked with the tie-break, so a purge could be authorized by a
  checkpoint the verification command would not call latest.

  Every change-log read takes its order from here. `id` is a UUID, so the order it
  gives is arbitrary but **total** and stable: that is all a tie-break has to be.
*/

export type ChangeLogOrderClause =
  | { readonly createdAt: "asc" | "desc" }
  | { readonly id: "asc" | "desc" }
  | { readonly chainPartition: "asc" | "desc" }
  | { readonly sequence: "asc" | "desc" };

/** Pages and the chain head: newest first, ties broken by id. */
export function changeLogNewestFirst(): ChangeLogOrderClause[] {
  return [{ createdAt: "desc" }, { id: "desc" }];
}

/** Retention scans: oldest first, ties broken by id, so a purge walks the log once. */
export function changeLogOldestFirst(): ChangeLogOrderClause[] {
  return [{ createdAt: "asc" }, { id: "asc" }];
}

/**
 * The chain itself: one partition at a time, links in write order. `createdAt` is
 * already forced forward by the recorder, but a legacy row can share a
 * millisecond, so the id stays as the last word.
 */
export function changeLogChainOrder(): ChangeLogOrderClause[] {
  return [{ chainPartition: "asc" }, { createdAt: "asc" }, { id: "asc" }];
}

/** Correlation reads (`trace`): the total order the log promises, then time and id. */
export function changeLogSequenceOrder(): ChangeLogOrderClause[] {
  return [{ sequence: "asc" }, { createdAt: "asc" }, { id: "asc" }];
}

/**
 * "The latest published checkpoint" — **one** definition. The purge and the CLI
 * both ask this question, and a purge is legal only for rows the answer covers, so
 * two answers are one too many.
 */
export function latestCheckpointOrder(): ChangeLogOrderClause[] {
  return changeLogNewestFirst();
}
