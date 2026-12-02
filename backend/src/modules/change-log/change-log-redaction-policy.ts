import { changeLogEntityTypes } from './change-log.constants';

/**
 * W3.20 (`BA-clog-04`): which entity types redact their sensitive content before
 * the recorder sees it, and which fields those policies cover.
 *
 * The central redaction in `change-log-redaction.ts` is a **deny-list** of key
 * names: it can only catch what is named like a secret. Confidential ticket
 * content and secret setting values do not announce themselves that way, so they
 * are redacted by a domain policy first and the registry here says where — a new
 * entity type that starts persisting secrets must either appear in this table or
 * rely on the deny-list, and the contract test makes that a decision rather than
 * an omission.
 *
 * Fields are stated for the reader and for the contract test; they are not paths
 * the recorder can enforce, because a snapshot's shape is a domain concern.
 */
export type ChangeLogRedactionPolicy = {
  /** Where the field-level redaction happens before the recorder is called. */
  readonly redactedBy:
    | 'central-only'
    | 'settings-visibility'
    | 'ticket-confidential-policy';
  /** Field names that policy hides; empty when only the central deny-list applies. */
  readonly fields: readonly string[];
};

const centralOnly: ChangeLogRedactionPolicy = { redactedBy: 'central-only', fields: [] };

export const changeLogRedactionPolicies = Object.freeze<
  Record<string, ChangeLogRedactionPolicy>
>({
  [changeLogEntityTypes.setting]: {
    redactedBy: 'settings-visibility',
    // `redactIfSecret` replaces the value when the definition is `secret`.
    fields: ['value'],
  },
  [changeLogEntityTypes.ticket]: {
    redactedBy: 'ticket-confidential-policy',
    // Confidential text is hidden by `redactConfidentialSnapshotFields` when the
    // ticket/configuration marks it confidential.
    fields: ['title', 'description'],
  },
  [changeLogEntityTypes.routingRule]: centralOnly,
  [changeLogEntityTypes.ticketParticipant]: centralOnly,
  [changeLogEntityTypes.ticketLink]: centralOnly,
  [changeLogEntityTypes.ticketTimeLog]: centralOnly,
  [changeLogEntityTypes.ticketAttachment]: centralOnly,
  [changeLogEntityTypes.knowledgeArticle]: centralOnly,
  [changeLogEntityTypes.businessHoursCalendar]: centralOnly,
  [changeLogEntityTypes.slaProfile]: centralOnly,
  [changeLogEntityTypes.slaRule]: centralOnly,
  [changeLogEntityTypes.ticketSlaState]: centralOnly,
  [changeLogEntityTypes.configVersion]: centralOnly,
});

export function getChangeLogRedactionPolicy(
  entityType: string,
): ChangeLogRedactionPolicy {
  return changeLogRedactionPolicies[entityType] ?? centralOnly;
}
