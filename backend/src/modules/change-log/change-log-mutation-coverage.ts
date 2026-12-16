/*
  W3.79 (`BA-clog-15`): the audit's last question about the change log was not
  "is the writer transactional" (W3.16 answered that) but "does every mutation
  of a logged table reach a writer at all". A helper that nobody calls leaves no
  trace, and no amount of testing the helper notices it.

  This module answers that question by scanning the backend source and demanding
  a disposition for every file that mutates one of the thirteen logged models
  without writing a change-log row itself:

  - the file writes the log (its own `recordXChange` / `recordChangeLog` call) — covered by itself;
  - `delegates`: the row is part of an operation whose log is written one level up,
    and `loggedBy` names that module — checked to actually contain a log write;
  - `not-history`: the write is not a change a history reader should see. The
    category says *why* (derived aggregate, liveness marker, seed, privacy
    maintenance, ...) and the reason says which decision it belongs to.

  `checkChangeLogMutationCoverage` is the whole proof; the spec runs it over
  `src/**` and fails on an undispositioned mutation, a stale disposition (the
  file no longer mutates what it claimed), a `delegates` entry whose
  `loggedBy` writes nothing, or an entry without a reason.

  Limit, stated on purpose: the scan matches Prisma delegate calls. Raw SQL
  (`$executeRaw*`) against a logged table would not be seen. Every raw statement
  in the backend lives in the change-log, retention and anonymization modules,
  where the writers are explicit; a new one has to be reviewed by hand.
*/

import { changeLogEntityTypes } from './change-log.constants';

export type ChangeLogEntityType = (typeof changeLogEntityTypes)[keyof typeof changeLogEntityTypes];

/**
 * Why a file mutates a logged table without writing a change-log row.
 * - `delegates`: the caller writes the row for the whole operation.
 * - `derived`: the written value is a fact recomputed from other rows, not a
 *   decision somebody made; the decision itself is logged where it is taken.
 * - `counter`: cached aggregate (counts, sums, ratings) kept in step with rows.
 * - `liveness`: presence marker ("still working", last heartbeat, expiry touch).
 * - `config-snapshot`: rows replaced as the content of one recorded config version.
 * - `privacy-maintenance`: erasure, retention and legal hold; the change log
 *   itself is what these must not rewrite, and AuditLog records the action.
 * - `audit-log-owner`: the operation is recorded in AuditLog by design (ops CLI).
 * - `seed`: demo/baseline data written outside any user request.
 */
export type ChangeLogMutationCategory =
  | 'delegates'
  | 'derived'
  | 'counter'
  | 'liveness'
  | 'config-snapshot'
  | 'privacy-maintenance'
  | 'audit-log-owner'
  | 'seed';

export const changeLogMutationCategories: Readonly<Record<ChangeLogMutationCategory, string>> = Object.freeze({
  delegates: 'Caller writes the change-log row for the whole operation.',
  derived: 'Value is recomputed from other rows; the decision is logged where it is taken.',
  counter: 'Cached aggregate (count/sum/rating) kept in step with the rows it summarises.',
  liveness: 'Presence marker (heartbeat, expiry touch), not content.',
  'config-snapshot': 'Rows replaced as the content of one recorded config version.',
  'privacy-maintenance': 'Erasure, retention or legal hold; the action is recorded in AuditLog.',
  'audit-log-owner': 'Operation is recorded in AuditLog by design (ops CLI).',
  seed: 'Demo/baseline data written outside any user request.',
});

export type ChangeLogMutationDisposition = {
  /** Path relative to `src/`. */
  readonly module: string;
  /** Entity types whose tables this file mutates without logging them itself. */
  readonly entityTypes: readonly ChangeLogEntityType[];
  readonly category: ChangeLogMutationCategory;
  /** One line: which decision makes this write not a history entry. Never empty. */
  readonly reason: string;
  /** Required for `delegates`; must contain the log write. */
  readonly loggedBy?: string;
};

/** Prisma delegate name → change-log entity type, for every logged table. */
const modelEntityTypes: Readonly<Record<string, ChangeLogEntityType>> = Object.freeze({
  ticket: changeLogEntityTypes.ticket,
  ticketParticipant: changeLogEntityTypes.ticketParticipant,
  ticketLink: changeLogEntityTypes.ticketLink,
  ticketTimeLog: changeLogEntityTypes.ticketTimeLog,
  ticketAttachment: changeLogEntityTypes.ticketAttachment,
  knowledgeArticle: changeLogEntityTypes.knowledgeArticle,
  appSetting: changeLogEntityTypes.setting,
  routingRule: changeLogEntityTypes.routingRule,
  businessHoursCalendar: changeLogEntityTypes.businessHoursCalendar,
  slaProfile: changeLogEntityTypes.slaProfile,
  slaRule: changeLogEntityTypes.slaRule,
  ticketSlaState: changeLogEntityTypes.ticketSlaState,
  configVersion: changeLogEntityTypes.configVersion,
});

const mutationMethods = 'create|createMany|update|updateMany|upsert|delete|deleteMany';

/**
 * A file proves it writes the change log when it imports one of the writers.
 * Matching the import specifier (not a free-text mention) means a comment that
 * names a helper does not count as a write, and both quote styles are accepted.
 * Imports rather than call shapes keep bulk operations in view: they reach the
 * log through `auditBulkTicketChange`, which is not shaped like the per-entity
 * helpers.
 */
const changeLogWriteEvidence =
  /\bfrom ['"][^'"]*(?:change-log\/record-change-log|record-(?:ticket|collaboration|sla|templates|knowledge-article|config-version)-change|audit-bulk-ticket-change)['"]|recordChangeLog\(/u;

export type ChangeLogSourceFile = {
  /** Path relative to `src/`. */
  readonly path: string;
  readonly source: string;
};

export type ChangeLogUndispositionedMutation = {
  readonly path: string;
  readonly entityTypes: readonly ChangeLogEntityType[];
};

export type ChangeLogMutationCoverageReport = {
  /** Files that mutate a logged table and write no row of their own. */
  readonly mutations: readonly ChangeLogUndispositionedMutation[];
  /** Mutations with no entry in the disposition table. */
  readonly undispositioned: readonly ChangeLogUndispositionedMutation[];
  /** Entries whose file no longer mutates exactly the listed entity types. */
  readonly stale: readonly ChangeLogMutationDisposition[];
  /** `delegates` entries without a `loggedBy`, or whose `loggedBy` logs nothing. */
  readonly unproven: readonly ChangeLogMutationDisposition[];
  /** Entries with an empty reason. */
  readonly unexplained: readonly ChangeLogMutationDisposition[];
  readonly covered: boolean;
};

/** Files that mutate a logged table without writing a change-log row themselves. */
export function scanChangeLogMutations(
  files: readonly ChangeLogSourceFile[],
): readonly ChangeLogUndispositionedMutation[] {
  const found: ChangeLogUndispositionedMutation[] = [];
  for (const file of files) {
    if (changeLogWriteEvidence.test(file.source)) {
      continue;
    }
    const entityTypes = new Set<ChangeLogEntityType>();
    for (const [model, entityType] of Object.entries(modelEntityTypes)) {
      const pattern = new RegExp(`\\.${model}\\.(?:${mutationMethods})\\(`, 'u');
      if (pattern.test(file.source)) {
        entityTypes.add(entityType);
      }
    }
    if (entityTypes.size > 0) {
      found.push({ path: file.path, entityTypes: Object.freeze([...entityTypes].sort()) });
    }
  }
  return Object.freeze(found.sort((left, right) => left.path.localeCompare(right.path)));
}

function sameEntityTypes(left: readonly string[], right: readonly string[]): boolean {
  return [...left].sort().join(',') === [...right].sort().join(',');
}

/**
 * The proof itself: every mutation dispositioned, every disposition true, every
 * delegation backed by a module that writes the log, every reason filled in.
 */
export function checkChangeLogMutationCoverage(
  files: readonly ChangeLogSourceFile[],
  dispositions: readonly ChangeLogMutationDisposition[] = changeLogMutationDispositions,
): ChangeLogMutationCoverageReport {
  const mutations = scanChangeLogMutations(files);
  const byPath = new Map<string, ChangeLogUndispositionedMutation>();
  for (const mutation of mutations) {
    byPath.set(mutation.path, mutation);
  }
  const source = new Map<string, string>();
  for (const file of files) {
    source.set(file.path, file.source);
  }
  const dispositioned = new Set(dispositions.map((entry) => entry.module));

  const undispositioned = mutations.filter((mutation) => !dispositioned.has(mutation.path));

  const stale = dispositions.filter((entry) => {
    const mutation = byPath.get(entry.module);
    return mutation === undefined || !sameEntityTypes(mutation.entityTypes, entry.entityTypes);
  });

  const unproven = dispositions.filter((entry) => {
    if (entry.category !== 'delegates') {
      return entry.loggedBy !== undefined;
    }
    if (entry.loggedBy === undefined) {
      return true;
    }
    const loggedBySource = source.get(entry.loggedBy);
    return loggedBySource === undefined || !changeLogWriteEvidence.test(loggedBySource);
  });

  const unexplained = dispositions.filter((entry) => entry.reason.trim().length === 0);

  return {
    mutations,
    undispositioned,
    stale,
    unproven,
    unexplained,
    covered:
      undispositioned.length === 0 &&
      stale.length === 0 &&
      unproven.length === 0 &&
      unexplained.length === 0,
  };
}

export {
  modelEntityTypes as changeLogMutationModelEntityTypes,
  changeLogWriteEvidence as changeLogMutationWriteEvidence,
};

/*
  The table. One entry per file the scan finds; a new mutation file fails the
  spec until somebody writes the line that explains it — which is the point.
*/
export const changeLogMutationDispositions: readonly ChangeLogMutationDisposition[] = Object.freeze([
  {
    module: 'cli/config-version-snapshots.ts',
    entityTypes: [changeLogEntityTypes.configVersion],
    category: 'audit-log-owner',
    reason:
      'W1.17 backfill fills only SHA-256/byte-count metadata derived from the unchanged snapshot; each checkpoint and the terminal operation are recorded in AuditLog.',
  },
  {
    module: 'cli/secrets.ts',
    entityTypes: [changeLogEntityTypes.setting],
    category: 'audit-log-owner',
    reason: 'Rotacija tajni je ops radnja iz runbooka; svaki upis zapisuje AuditLog kroz recordAuditEntry.',
  },
  {
    module: 'cli/settings-secret-inventory.ts',
    entityTypes: [changeLogEntityTypes.setting],
    category: 'audit-log-owner',
    reason:
      'W3.94 inventar/popravka secret redova je ops radnja iz runbooka; svaki upis zapisuje AuditLog kroz recordAuditEntry.',
  },
  {
    module: 'modules/config-versioning/apply-routing-snapshot.ts',
    entityTypes: [changeLogEntityTypes.routingRule],
    category: 'config-snapshot',
    reason: 'Vraćanje pravila iz snimke konfiguracije; cijela operacija je jedan config_version zapis.',
  },
  {
    module: 'modules/config-versioning/apply-settings-snapshot.ts',
    entityTypes: [changeLogEntityTypes.setting],
    category: 'config-snapshot',
    reason: 'Vraćanje postavki iz snimke konfiguracije; cijela operacija je jedan config_version zapis.',
  },
  {
    module: 'modules/config-versioning/apply-sla-snapshot.ts',
    entityTypes: [
      changeLogEntityTypes.businessHoursCalendar,
      changeLogEntityTypes.slaProfile,
      changeLogEntityTypes.slaRule,
    ],
    category: 'config-snapshot',
    reason: 'Vraćanje SLA snimke; cijela operacija je jedan config_version zapis.',
  },
  {
    module: 'modules/config-versioning/config-versioning.repository.ts',
    entityTypes: [changeLogEntityTypes.configVersion],
    category: 'delegates',
    reason: 'Repozitorij upisuje red verzije; zapis u change log pravi aktivacija, ne repozitorij.',
    loggedBy: 'modules/config-versioning/persist-activated-config-version.ts',
  },
  {
    module: 'modules/config-versioning/create-config-version-row.ts',
    entityTypes: [changeLogEntityTypes.configVersion],
    category: 'delegates',
    reason: 'Red verzije nastaje prije nego je aktivirana; change log zapisuje aktivacija sa autorom.',
    loggedBy: 'modules/config-versioning/persist-activated-config-version.ts',
  },
  {
    module: 'modules/config-versioning/record-shadow-evidence.ts',
    entityTypes: [changeLogEntityTypes.configVersion],
    category: 'derived',
    reason: 'Shadow evidencija je rezultat probe primjene; zapis verzije pripada aktivaciji.',
  },
  {
    module: 'modules/directory-sync/seed-manual-directory-catalog.ts',
    entityTypes: [changeLogEntityTypes.setting],
    category: 'seed',
    reason: 'Početni katalog direktorija za novu instalaciju; nema korisničke radnje koju bi historija pokazala.',
  },
  {
    module: 'modules/install/upsert-install-setting.ts',
    entityTypes: [changeLogEntityTypes.setting],
    category: 'delegates',
    reason: 'Install korak upisuje postavku; završetak instalacije zapisuje je kao jednu promjenu.',
    loggedBy: 'modules/install/persist-install-completion.ts',
  },
  {
    module: 'modules/knowledge-base/knowledge-feedback-rating.ts',
    entityTypes: [changeLogEntityTypes.knowledgeArticle],
    category: 'counter',
    reason: 'ratingCount/ratingSum su keširani agregat glasova; glas i stanje članka se zapisuju odvojeno.',
  },
  {
    module: 'modules/knowledge-base/portal/update-article-counters.ts',
    entityTypes: [changeLogEntityTypes.knowledgeArticle],
    category: 'counter',
    reason: 'Brojači pregleda su agregat posjeta, ne promjena sadržaja članka.',
  },
  {
    module: 'modules/privacy/anonymization/anonymization-executor.ts',
    entityTypes: [
      changeLogEntityTypes.ticket,
      changeLogEntityTypes.ticketAttachment,
      changeLogEntityTypes.ticketParticipant,
    ],
    category: 'privacy-maintenance',
    reason: 'Anonimizacija je izvršenje odluke o brisanju; zapisana je u AuditLog i u tombstone-u.',
  },
  {
    module: 'modules/privacy/anonymization/scrub-knowledge-mentions.ts',
    entityTypes: [changeLogEntityTypes.knowledgeArticle],
    category: 'privacy-maintenance',
    reason: 'Uklanjanje imena iz članaka je dio iste anonimizacije; ime se ne smije naći u historiji.',
  },
  {
    module: 'modules/privacy/anonymization/scrub-problem-mentions.ts',
    entityTypes: [changeLogEntityTypes.knowledgeArticle],
    category: 'privacy-maintenance',
    reason: 'Uklanjanje imena iz problema je dio iste anonimizacije; ime se ne smije naći u historiji.',
  },
  {
    module: 'modules/privacy/legal-hold/legal-hold.service.ts',
    entityTypes: [changeLogEntityTypes.ticket],
    category: 'privacy-maintenance',
    reason: 'Legal hold mijenja samo zastavicu zadržavanja; odluka je zapisana u AuditLog.',
  },
  {
    module: 'modules/privacy/retention/config-content-retention.executor.ts',
    entityTypes: [changeLogEntityTypes.configVersion],
    category: 'privacy-maintenance',
    reason: 'Retencija briše sadržaj snimke po politici; brisanje zapisuje retention executor u AuditLog.',
  },
  {
    module: 'modules/privacy/retention/knowledge-content-retention.executor.ts',
    entityTypes: [changeLogEntityTypes.knowledgeArticle],
    category: 'privacy-maintenance',
    reason: 'Retencija vraća članak na prazan sadržaj po politici; radnja je u AuditLog-u.',
  },
  {
    module: 'modules/privacy/retention/problem-content-retention.executor.ts',
    entityTypes: [changeLogEntityTypes.knowledgeArticle],
    category: 'privacy-maintenance',
    reason: 'Retencija vraća problem na prazan sadržaj po politici; radnja je u AuditLog-u.',
  },
  {
    module: 'modules/privacy/retention/retention-executors.ts',
    entityTypes: [
      changeLogEntityTypes.ticket,
      changeLogEntityTypes.ticketAttachment,
      changeLogEntityTypes.ticketTimeLog,
    ],
    category: 'privacy-maintenance',
    reason: 'Retencija briše redove po politici; svaki izvršeni prolaz zapisuje se u AuditLog.',
  },
  {
    module: 'modules/routing/create-routing-rule.ts',
    entityTypes: [changeLogEntityTypes.routingRule],
    category: 'delegates',
    reason: 'Pravilo se upisuje u servisu; promjena se zapisuje zajedno sa ostatkom izmjene pravila.',
    loggedBy: 'modules/routing/persist-routing-rule-change.ts',
  },
  {
    module: 'modules/sla/persist-ticket-sla-state.ts',
    entityTypes: [changeLogEntityTypes.ticketSlaState],
    category: 'derived',
    reason: 'SLA stanje je projekcija rokova i pravila koju preračunava tajmer, ne odluka koju je neko donio.',
  },
  {
    module: 'modules/tickets/approvals/claim-ticket-approval-decision.ts',
    entityTypes: [changeLogEntityTypes.ticket],
    category: 'delegates',
    reason: 'Zauzimanje odluke je dio decide-ticket-approval; on zapisuje promjenu kartice.',
    loggedBy: 'modules/tickets/approvals/decide-ticket-approval.ts',
  },
  {
    module: 'modules/tickets/approvals/ensure-ticket-approval-gate.ts',
    entityTypes: [changeLogEntityTypes.ticket],
    category: 'delegates',
    reason: 'Kapija odobrenja nastaje unutar prosljeđivanja kartice, koje zapisuje promjenu.',
    loggedBy: 'modules/tickets/forwarding/forward-ticket.ts',
  },
  {
    module: 'modules/tickets/attachments/raise-stored-attachment-classification.ts',
    entityTypes: [changeLogEntityTypes.ticketAttachment],
    category: 'derived',
    reason: 'Klasifikacija priloga se pri čitanju izvodi iz klasifikacije kartice; nije nova odluka.',
  },
  {
    module: 'modules/tickets/collaboration-extras/transfer-ticket-links.ts',
    entityTypes: [changeLogEntityTypes.ticketLink],
    category: 'delegates',
    reason: 'Veze se prenose pri spajanju kartica; spajanje zapisuje jednu promjenu.',
    loggedBy: 'modules/tickets/merge/apply-ticket-merge.ts',
  },
  {
    module: 'modules/tickets/create-ticket-message.ts',
    entityTypes: [changeLogEntityTypes.ticket],
    category: 'derived',
    reason: 'Poruka pomjera firstResponseAt i status na osnovu same poruke; sadržaj poruke nije history zapis.',
  },
  {
    module: 'modules/tickets/create-ticket.ts',
    entityTypes: [changeLogEntityTypes.ticket],
    category: 'delegates',
    reason: 'Kreiranje kartice je jedna radnja; prateći zapis (status, prioritet, SLA) piše se poslije inserta.',
    loggedBy: 'modules/tickets/write-created-ticket-follow-up.ts',
  },
  {
    module: 'modules/tickets/seed-default-ticket-participants.ts',
    entityTypes: [changeLogEntityTypes.ticketParticipant],
    category: 'delegates',
    reason: 'Početni učesnici su dio kreiranja kartice i zapisuju se sa njom.',
    loggedBy: 'modules/tickets/write-created-ticket-follow-up.ts',
  },
  {
    module: 'modules/tickets/seed-tickets-sla-timers.ts',
    entityTypes: [
      changeLogEntityTypes.businessHoursCalendar,
      changeLogEntityTypes.slaProfile,
      changeLogEntityTypes.slaRule,
    ],
    category: 'seed',
    reason: 'Demo podaci za razvojno okruženje; skripta nema importera u aplikacijskom kodu.',
  },
  {
    module: 'modules/tickets/split/transfer-split-attachments.ts',
    entityTypes: [changeLogEntityTypes.ticketAttachment],
    category: 'delegates',
    reason: 'Prilozi se prenose pri podjeli kartice; podjela zapisuje promjenu obje kartice.',
    loggedBy: 'modules/tickets/split/split-ticket.ts',
  },
  {
    module: 'modules/tickets/sync-assignee-participant.ts',
    entityTypes: [changeLogEntityTypes.ticketParticipant],
    category: 'delegates',
    reason: 'Učesnik se dodaje uz dodjelu kartice, a dodjela zapisuje promjenu.',
    loggedBy: 'modules/tickets/assignment/claim-ticket.ts',
  },
  {
    module: 'modules/tickets/sync-handler-group-participant.ts',
    entityTypes: [changeLogEntityTypes.ticketParticipant],
    category: 'delegates',
    reason: 'Učesnik se dodaje uz promjenu grupe pri prosljeđivanju, koje zapisuje promjenu.',
    loggedBy: 'modules/tickets/forwarding/forward-ticket.ts',
  },
  {
    module: 'modules/tickets/time-tracking/heartbeat-ticket-time-log.ts',
    entityTypes: [changeLogEntityTypes.ticketTimeLog],
    category: 'liveness',
    reason: 'lastHeartbeatAt je znak da je tab živ; upis se namjerno preskače u intervalu.',
  },
  {
    module: 'modules/tickets/unrouted/unrouted-sweep.service.ts',
    entityTypes: [changeLogEntityTypes.ticket],
    category: 'derived',
    reason: 'Sweep samo gasi zastavicu neraspoređenosti koju je dodjela već promijenila i zapisala.',
  },
]);
