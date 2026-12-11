export type TicketPersonRef = {
  readonly id: string;
  readonly displayName: string;
};

export type TicketGroupRef = {
  readonly id: string;
  readonly name: string;
};

export type TicketPeopleResponse = {
  readonly users: readonly TicketPersonRef[];
  readonly groups: readonly TicketGroupRef[];
};

export type TicketCandidatesResponse = {
  readonly assignees: readonly TicketPersonRef[];
  readonly watchers: readonly TicketPersonRef[];
};

export const ticketHistoryFields = [
  'status',
  'priority',
  'impact',
  'urgency',
  'assignedUser',
  'assignedGroup',
] as const;

export type TicketHistoryField = (typeof ticketHistoryFields)[number];

export type TicketHistoryChange = {
  readonly field: TicketHistoryField;
  /** Enum value for status/priority/impact/urgency, a display name otherwise. */
  readonly from: string | null;
  readonly to: string | null;
};

export type TicketHistoryEntry = {
  readonly id: string;
  readonly createdAt: string;
  readonly actorUserId: string | null;
  readonly actorName: string | null;
  /**
   * W3.82 (`BA-clog-18`): **who** acted is a fact the row carries, not something a
   * reader infers from a missing name.
   *
   * The panel used to say "System" for every `actorName === null`, which conflated
   * three different events: a scheduler wrote the row (`system`), the account that
   * wrote it no longer exists (`user` + `actorDeleted`, the name frozen at write
   * time and possibly erased later), and a row older than the actor snapshot whose
   * name nobody captured (`unknown`). Each one is a different statement about
   * accountability, so the read model names it instead of leaving it to a fallback.
   */
  readonly actorType: 'system' | 'user' | 'unknown';
  /** The account is gone; `actorName` and `actorSubject` still say who it was. */
  readonly actorDeleted: boolean;
  /** An erasure replaced the name with a marker; the subject still answers "same actor". */
  readonly actorLabelErased: boolean;
  /** Stable id of the actor (snapshot first, live foreign key for older rows). */
  readonly actorSubject: string | null;
  readonly changes: readonly TicketHistoryChange[];
};

/**
 * W3.74 (`BA-clog-10`): the history panel is a bounded page, and it says so.
 * `truncated` means older edits exist that this response does not contain — the
 * client shows that instead of presenting a window as if it were the whole story.
 */
export type TicketHistoryResponse = {
  readonly items: readonly TicketHistoryEntry[];
  readonly truncated: boolean;
};

export type TicketComposerAccess = 'requester' | 'staff' | 'both';

export type TicketReopenAllowedAction = {
  readonly enabled: boolean;
  readonly eligible: boolean;
  readonly createsNewTicket: boolean;
  readonly windowEndsAt: string | null;
};

export type TicketAllowedActions = {
  readonly composerAccess: TicketComposerAccess;
  readonly claim: boolean;
  readonly changeStatus: boolean;
  readonly split: boolean;
  /** Package 1.1: forward to another group (cross-OU is checked per target). */
  readonly forward: boolean;
  /** Package 1.2: manual priority (P2), merge into another ticket (M5), unmerge (M6). */
  readonly overridePriority: boolean;
  readonly merge: boolean;
  readonly unmerge: boolean;
  readonly requestRemote: boolean;
  readonly addInternalNote: boolean;
  readonly waitForUser: boolean;
  readonly manageParticipants: boolean;
  readonly trackTime: boolean;
  readonly uploadAttachments: boolean;
  readonly viewActivity: boolean;
  /** Package 5.2.3 (M8 B7): reopen reflects backend reopen.enabled + eligibility. */
  readonly reopen: TicketReopenAllowedAction;
};

export type TicketSlaUnavailableReason =
  | 'NO_PROFILE'
  | 'PROFILE_INACTIVE'
  | 'NO_RULE'
  | 'NO_CALENDAR'
  | 'NOT_APPLIED';

export type TicketSlaContextResponse = {
  readonly profileName: string | null;
  readonly calendarName: string | null;
  readonly unavailableReason: TicketSlaUnavailableReason | null;
};

export type TicketPublicActivityEntry = {
  readonly id: string;
  readonly createdAt: string;
  /** System event action, e.g. `ticket_resolved`. */
  readonly action: string;
  /** Who did it; null when the system did. */
  readonly actorName: string | null;
  /** Who the action was directed at, e.g. the agent a ticket was assigned to. */
  readonly targetName: string | null;
};
