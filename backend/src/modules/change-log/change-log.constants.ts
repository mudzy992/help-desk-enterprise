export const changeLogEntityTypes = {
  setting: 'setting',
  routingRule: 'routing_rule',
  ticket: 'ticket',
  ticketParticipant: 'ticket_participant',
  ticketLink: 'ticket_link',
  ticketTimeLog: 'ticket_time_log',
  ticketAttachment: 'ticket_attachment',
  knowledgeArticle: 'knowledge_article',
  businessHoursCalendar: 'business_hours_calendar',
  slaProfile: 'sla_profile',
  slaRule: 'sla_rule',
  ticketSlaState: 'ticket_sla_state',
  configVersion: 'config_version',
} as const;

/**
 * W3.73 (`BA-clog-09`): who acted. `system` means "no human actor" — a scheduler,
 * a migration, an install step — and is a fact the row states, not the absence
 * of one.
 */
export const changeLogActorTypes = {
  system: 'system',
  user: 'user',
} as const;

/**
 * W3.73: an erasure may not keep the person's name in `actorLabel`, and deleting
 * the row to remove it would destroy later links. The marker says what happened
 * instead, next to the `actorSubject` that still answers "the same actor".
 */
export const changeLogActorErasedLabel = '[erased]';

export const changeLogActions = {
  create: 'create',
  update: 'update',
  delete: 'delete',
} as const;

/**
 * W3.17 (`BA-clog-01`): an entry says what happened to a path instead of
 * overloading `null`. A missing side is **absent**, not `null`, so
 * `{}` -> `{field: null}` is an `add` and `{field: null}` -> `{}` is a `remove`.
 */
export const changeLogDiffOperations = {
  add: 'add',
  remove: 'remove',
  replace: 'replace',
} as const;

export const changeLogErrorCodes = {
  reasonRequired: 'REASON_REQUIRED',
  /** W3.19 (`BA-clog-03`): a row without a subject is not a row. */
  subjectRequired: 'SUBJECT_REQUIRED',
  /** The action is not one of `changeLogActions` (JSON in the diff is untyped). */
  actionInvalid: 'ACTION_INVALID',
  /** `diff.resourceType`/`resourceId` disagree with `entityType`/`entityId`. */
  resourceMismatch: 'RESOURCE_MISMATCH',
  /** The diff payload is not a well-formed, JSON-serialisable op list. */
  diffInvalid: 'DIFF_INVALID',
  /** `create` without an `after` (or `delete` without a `before`) describes nothing. */
  diffContradictsAction: 'DIFF_CONTRADICTS_ACTION',
  /** W3.72 (`BA-clog-08`): a maintenance session was opened without saying why. */
  maintenanceReasonRequired: 'CHANGE_LOG_MAINTENANCE_REASON_REQUIRED',
  /** W3.72: the row or checkpoint handed to the verifier cannot be read at all. */
  chainRecordInvalid: 'CHANGE_LOG_CHAIN_RECORD_INVALID',
} as const;

export const maximumChangeReasonLength = 512;

/**
 * W3.72 (`BA-clog-08`): the chain starts here. A row that links to the genesis
 * digest is the first row of its partition; the value is a fixed string rather
 * than an empty hash so "no previous row" has exactly one spelling.
 */
export const changeLogGenesisHash = '0'.repeat(64);

/**
 * The first key of the two-key advisory lock that serialises appends inside one
 * partition. Two writers that read the same head would produce two rows linking
 * to it, and a fork is indistinguishable from tampering. The lock is transaction
 * scoped, so it is released by the commit that writes the row it protected.
 */
export const changeLogChainLockKey = 872_001;

/**
 * Maintenance session that makes an UPDATE/DELETE/TRUNCATE on `ChangeLog` legal.
 * The database trigger reads these two settings, and it refuses the statement
 * when either the toggle is missing or the reason is blank — a nameless rewrite
 * is exactly what `BA-clog-08` is about.
 */
export const changeLogMaintenanceSettings = {
  toggle: 'app.change_log_maintenance',
  reason: 'app.change_log_maintenance_reason',
} as const;
