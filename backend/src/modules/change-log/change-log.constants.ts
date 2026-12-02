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
} as const;

export const maximumChangeReasonLength = 512;
