/*
  W3.16 (`BA-clog-05`): the traceability matrix the audit asked for — entity type
  to the module that writes its change log, and how that write is proven to be in
  a transaction.

  A matrix nobody checks drifts on the first new helper, so `change-log-contracts.spec.ts`
  reads this list and verifies all three claims against the source: the file
  exists, it writes through `recordChangeLog`, and it reaches that call from a
  transaction context (`withChangeLog(...)` or `asChangeLogTransaction(...)`).
  A new entity type, a renamed helper or a removed wrapper fails the spec.
*/

export type ChangeLogWriteSite = {
  /** Entity types this module writes. Some are module-local constants (SLA). */
  readonly entityTypes: readonly string[];
  /** Path relative to `src/`. */
  readonly module: string;
  /** Exported (or internal) function that performs the write. */
  readonly functionName: string;
  /**
   * How the transaction is guaranteed:
   * - `adopts-or-opens`: `withChangeLog` adopts a caller transaction or opens one;
   * - `adopts`: the function only ever receives a transaction and brands it.
   */
  readonly transaction: 'adopts-or-opens' | 'adopts';
};

export const changeLogWriteSites: readonly ChangeLogWriteSite[] = Object.freeze([
  {
    entityTypes: ['ticket'],
    module: 'modules/tickets/record-ticket-change.ts',
    functionName: 'recordTicketChange',
    transaction: 'adopts-or-opens',
  },
  {
    entityTypes: ['ticket_participant', 'ticket_link', 'ticket_time_log', 'ticket_attachment'],
    module: 'modules/tickets/record-collaboration-change.ts',
    functionName: 'recordCollaborationChange',
    transaction: 'adopts-or-opens',
  },
  {
    // SLA keeps its own entity constants: `sla_escalation_rule` and
    // `priority_matrix` are not in the central list, which is why the matrix
    // lists strings rather than only `changeLogEntityTypes` values.
    entityTypes: [
      'business_hours_calendar',
      'sla_profile',
      'sla_rule',
      'sla_escalation_rule',
      'priority_matrix',
      'ticket_sla_state',
    ],
    module: 'modules/sla/record-sla-change.ts',
    functionName: 'recordSlaChange',
    transaction: 'adopts-or-opens',
  },
  {
    entityTypes: ['ticket'],
    module: 'modules/templates/record-templates-change.ts',
    functionName: 'recordTemplatesChange',
    transaction: 'adopts-or-opens',
  },
  {
    entityTypes: ['knowledge_article'],
    module: 'modules/knowledge-base/record-knowledge-article-change.ts',
    functionName: 'recordKnowledgeArticleChange',
    transaction: 'adopts-or-opens',
  },
  {
    // A read-path log: viewing a confidential ticket writes history without a
    // mutation, so the helper opens the transaction itself.
    entityTypes: ['ticket'],
    module: 'modules/tickets/confidential/record-confidential-access-audit.ts',
    functionName: 'recordConfidentialAccessAudit',
    transaction: 'adopts-or-opens',
  },
  {
    entityTypes: ['setting'],
    module: 'modules/settings/persist-setting-value.ts',
    functionName: 'writeSetting',
    transaction: 'adopts',
  },
  {
    entityTypes: ['routing_rule'],
    module: 'modules/routing/persist-routing-rule-change.ts',
    functionName: 'persistRoutingRuleChange',
    transaction: 'adopts',
  },
  {
    entityTypes: ['config_version'],
    module: 'modules/config-versioning/record-config-version-change.ts',
    functionName: 'recordConfigVersionChange',
    transaction: 'adopts-or-opens',
  },
  {
    entityTypes: ['setting', 'routing_rule'],
    module: 'modules/install/ensure-install-jwt-signing-secret.ts',
    functionName: 'ensureInstallJwtSigningSecret',
    transaction: 'adopts-or-opens',
  },
  {
    entityTypes: ['routing_rule'],
    module: 'modules/install/ensure-install-seed-routing.ts',
    functionName: 'ensureInstallSeedRouting',
    transaction: 'adopts-or-opens',
  },
  {
    entityTypes: ['setting'],
    module: 'modules/install/persist-install-completion.ts',
    functionName: 'persistInstallCompletion',
    transaction: 'adopts',
  },
  {
    entityTypes: ['setting'],
    module: 'modules/install/persist-install-marker.ts',
    functionName: 'persistInstallMarker',
    transaction: 'adopts',
  },
  {
    entityTypes: ['ticket'],
    module: 'modules/tickets/csat/submit-ticket-csat.ts',
    functionName: 'submitTicketCsat',
    transaction: 'adopts',
  },
]);
