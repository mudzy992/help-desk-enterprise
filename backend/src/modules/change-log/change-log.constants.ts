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
  /** W3.74 (`BA-clog-10`): a history query that names no scope is "all history". */
  listScopeRequired: 'CHANGE_LOG_LIST_SCOPE_REQUIRED',
  /** W3.74: `take` is missing, not an integer, or above the maximum page. */
  listTakeInvalid: 'CHANGE_LOG_LIST_TAKE_INVALID',
  /** W3.74: the date window ends before it starts. */
  listRangeInvalid: 'CHANGE_LOG_LIST_RANGE_INVALID',
  /** W3.76 (`BA-clog-12`): a retention run that names no entity class is "everything". */
  retentionScopeRequired: 'CHANGE_LOG_RETENTION_SCOPE_REQUIRED',
  /** W3.76: the batch size is missing, not an integer, or above the maximum. */
  retentionTakeInvalid: 'CHANGE_LOG_RETENTION_TAKE_INVALID',
  /** W3.76: a purge without a checkpoint covering the rows would look like tampering. */
  purgeCheckpointRequired: 'CHANGE_LOG_PURGE_CHECKPOINT_REQUIRED',
  /** W3.78 (`BA-clog-14`): the same idempotent operation tried to write a second row. */
  idempotencyReplay: 'CHANGE_LOG_IDEMPOTENCY_REPLAY',
  /** W3.78: a correlation id that is not an id (too long, not a string). */
  correlationInvalid: 'CHANGE_LOG_CORRELATION_INVALID',
} as const;

export const maximumChangeReasonLength = 512;

/**
 * W3.74 (`BA-clog-10`): a history read is a page, never "the history".
 *
 * The ticket history used to load every row of a ticket (actor join and full JSON
 * diff included) before filtering in memory, so the cost of a request grew with
 * the age of the ticket — a slow query for the user and an availability risk for
 * everyone else. `maximumTake` is the largest page the helper will answer, and
 * `defaultTake` is the page a caller gets when it does not ask for one.
 */
/**
 * W3.78 (`BA-clog-14`): correlation ids come from headers and callers, so they are
 * bounded like every other attacker-influenced string that reaches a column. 200
 * characters fits a UUID, a ULID, a W3C trace id (`00-<32>-<16>-01`) and an
 * operator's ticket reference, and refuses a value that is really a payload.
 */
export const changeLogCorrelationLimits = {
  maximumLength: 200,
} as const;

export const changeLogListLimits = {
  defaultTake: 50,
  maximumTake: 200,
} as const;

/**
 * W3.76 (`BA-clog-12`): how much a retention run touches at once.
 *
 * `maximumBatch` is small on purpose: sealing rewrites rows and the database
 * records every statement, so a run that is too large is a long transaction on the
 * same table the product writes to. `legalHoldLookup` bounds the exclusion list an
 * operator's answer can grow to.
 */
export const changeLogRetentionLimits = {
  maximumBatch: 500,
  legalHoldLookup: 5000,
} as const;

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
