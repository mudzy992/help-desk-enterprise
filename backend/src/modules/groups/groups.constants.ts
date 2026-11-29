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
