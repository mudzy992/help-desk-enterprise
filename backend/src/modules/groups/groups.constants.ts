export const groupsConstants = {
  maximumNameLength: 120,
  maximumKeyLength: 120,
} as const;

export const closedGroupTicketStatuses = ['CLOSED', 'ARCHIVED'] as const;

/**
 * W2.40 (`BA-groups-05`): "still carries work" is one definition, shared by the
 * delete inventory (W2.12) and the flag lifecycle (W2.40). A record in a terminal
 * status does not block either path — it no longer needs the group.
 */
export const terminalProblemStatuses = ['RESOLVED', 'CLOSED', 'CANCELLED'] as const;
export const terminalChangeStatuses = ['CLOSED', 'REJECTED', 'CANCELLED'] as const;

/**
 * W2.61 (`BA-groups-09`): a group collection read is a page, not the whole
 * table. The default is what the admin screen asks for first; the ceiling is
 * what one request may materialize, so a client that wants "everything" has to
 * walk pages (and is stopped by its own aggregation ceiling) instead of turning
 * one request into an unbounded join.
 */
export const groupListDefaultTake = 50;
export const groupListMaximumTake = 100;

/**
 * W2.61: the detail response keeps a bounded preview of its members. The count
 * in the same response stays the true total, and `GET /groups/:id/members` is
 * the paginated read for the rest — a group with 10 000 members must not build
 * a 10 000-row response for a drawer that shows twenty.
 */
export const groupMemberPreviewTake = 50;
export const groupMemberDefaultTake = 50;
export const groupMemberMaximumTake = 100;
