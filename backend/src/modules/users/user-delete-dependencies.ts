/**
 * W2.46 (`BA-users-08`): what stops a hard delete, in one place.
 *
 * `deleteUser` used to ask one question — „does this account have open tickets?“ — and let the
 * database answer the rest. But a real historical account also appears in rows whose foreign key
 * is `onDelete: Restrict`, so the next `DELETE` failed on a raw Prisma `P2003` (a 500) after the
 * audit entry had already been written inside the transaction. Which relations those are was
 * implicit in the schema, so adding a model silently changed what an operator saw.
 *
 * This inventory is explicit and the drift test (`user-delete-dependencies.spec.ts`) re-reads the
 * Prisma schema and fails when a restrictive relation to `User` is not listed here.
 *
 * Only `Restrict` relations block. `Cascade` rows leave with the account and `SetNull` rows keep
 * their history with the reference cleared — neither is an operator decision.
 *
 * Lifecycle note: the audit finding prefers deactivation/anonymization over a hard delete, and
 * this package keeps hard delete as the exception it already was — but the exception now answers a
 * documented `409 DELETE_RESTRICTED` with a per-relation count instead of a database error.
 */
export const userDeleteRestrictiveRelations = [
  // Ticket history keeps its people. A requester cannot be erased while the ticket exists.
  {
    kind: 'requestedTickets',
    model: 'Ticket',
    field: 'requesterId',
    userField: 'requestedTickets',
    /*
      The same relation already carries a **filtered** count for the open-ticket check
      (`_count.requestedTickets` with a status filter). Prisma cannot answer two different
      questions under one key, so the total is counted by a separate query and merged in;
      spreading it here would silently replace the filtered count with the total.
    */
    countedSeparately: true,
  },
  { kind: 'timeLogs', model: 'TicketTimeLog', field: 'userId', userField: 'timeLogs' },
  {
    kind: 'uploadedAttachments',
    model: 'TicketAttachment',
    field: 'uploadedByUserId',
    userField: 'uploadedAttachments',
  },
  { kind: 'csatSubmissions', model: 'TicketCsat', field: 'submittedByUserId', userField: 'csatSubmissions' },
  {
    kind: 'grantedConfidentialGrants',
    model: 'TicketConfidentialGrant',
    field: 'grantedByUserId',
    userField: 'grantedConfidential',
  },
  {
    kind: 'problemResolutionRuns',
    model: 'ProblemResolutionRun',
    field: 'actorUserId',
    userField: 'problemResolutionRuns',
  },
  { kind: 'breakGlassEvents', model: 'BreakGlassEvent', field: 'actorUserId', userField: 'breakGlassEvents' },
] as const;

export type UserDeleteDependencyRelation = (typeof userDeleteRestrictiveRelations)[number]['kind'];

export type UserDeleteBlocker = { readonly kind: UserDeleteDependencyRelation; readonly count: number };

/** Relation counts as returned by `user.findUnique({ select: { _count: … } })`. */
export type UserDeleteDependencyCounts = Partial<
  Record<(typeof userDeleteRestrictiveRelations)[number]['userField'], number | undefined>
>;

/**
 * Pure decision, so the caller can read every count in the `findUnique` it already performs and
 * no extra round trip is needed. A count that the query did not ask for is treated as zero — the
 * drift test is what keeps that from hiding a relation.
 */
export function userDeleteBlockers(counts: UserDeleteDependencyCounts): readonly UserDeleteBlocker[] {
  const blockers: UserDeleteBlocker[] = [];
  for (const relation of userDeleteRestrictiveRelations) {
    const count = counts[relation.userField] ?? 0;
    if (count > 0) blockers.push({ kind: relation.kind, count });
  }
  return blockers;
}

/**
 * `{ select: { …: true } }` for the `_count` block; one source for the query and the inventory.
 * Relations counted by their own query are skipped — a plain `true` under the same key would
 * overwrite the filtered open-ticket count.
 */
export function userDeleteDependencyCountSelect(): Record<string, true> {
  return Object.fromEntries(
    userDeleteRestrictiveRelations
      .filter((relation) => !('countedSeparately' in relation))
      .map((relation) => [relation.userField, true]),
  ) as Record<string, true>;
}

