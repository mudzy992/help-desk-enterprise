/**
 * W3.28 (`BA-config-versioning-05`): the apply phase was an undocumented mix of
 * replace, upsert and skip, and "the version is ACTIVE" was treated as proof that
 * the live state equals the snapshot. Neither was written down anywhere, so an
 * operator reading a snapshot could not tell which of its rows would be **wiped**
 * (routing rules), which would be **merged** (SLA calendars), and which would be
 * **ignored** (settings the registry does not know).
 *
 * This file is the contract. It is data, not prose: the same table is served by
 * `GET /config-versions/apply-contract`, used by the preflight plan, and asserted
 * by a spec, so a domain whose behaviour changes without its entry changing fails
 * a test rather than a customer.
 *
 * The three modes:
 * - `upsert`  — rows named in the snapshot are created or updated; rows the
 *               snapshot does not name are left alone;
 * - `replace` — the phase owns the table: everything not in the snapshot is
 *               deleted, so an empty list in the snapshot means "delete all";
 * - `upsert-with-child-replace` — the parent rows are upserted and their child
 *               rows are replaced wholesale (a calendar's holidays).
 */
export const configApplyDomains = [
  'settings',
  'routing',
  'sla',
  'catalog',
  'templates',
] as const;

export type ConfigApplyDomain = (typeof configApplyDomains)[number];

export type ConfigApplyMode = 'upsert' | 'replace' | 'upsert-with-child-replace';

/**
 * How the post-apply parity check proves that the write landed:
 * - `exact` — read the rows back and compare every field the apply owns;
 * - `hash`  — recompute the catalog state hash and compare it with the applied one;
 * - `set`   — compare the identity set (ids) and the fields that decide visibility.
 */
export type ConfigApplyParity = 'exact' | 'hash' | 'set';

export type ConfigApplyContract = {
  readonly domain: ConfigApplyDomain;
  readonly mode: ConfigApplyMode;
  /** Tables this phase writes. */
  readonly writes: readonly string[];
  /** What the phase can remove; empty means it never deletes. */
  readonly deletes: readonly string[];
  /** Documented reasons a row named in the snapshot is not written. */
  readonly skips: readonly string[];
  readonly parity: ConfigApplyParity;
  readonly summary: string;
};

export const configApplyContracts: Readonly<
  Record<ConfigApplyDomain, ConfigApplyContract>
> = Object.freeze({
  settings: {
    domain: 'settings',
    mode: 'upsert',
    writes: ['AppSetting', 'ConfigRevision'],
    deletes: [],
    skips: [
      'a key the settings registry does not define (the snapshot came from another build)',
      'a setting whose visibility is `secret` (secrets are never part of a snapshot)',
    ],
    parity: 'exact',
    summary:
      'One upsert per known, non-secret key, then one revision bump for the whole apply. Settings the snapshot does not mention keep their value.',
  },
  routing: {
    domain: 'routing',
    mode: 'replace',
    writes: ['RoutingRule', 'RoutingConfiguration'],
    deletes: ['RoutingRule'],
    skips: [],
    parity: 'exact',
    summary:
      'The rule table is replaced: every rule not in the snapshot is deleted, so an empty rule list means "no routing rules". The routing configuration row is merged through settings.',
  },
  sla: {
    domain: 'sla',
    mode: 'upsert-with-child-replace',
    writes: ['BusinessHoursCalendar', 'CalendarHoliday', 'SlaProfile', 'SlaRule', 'SlaEscalationRule', 'PriorityMatrixRule'],
    deletes: ['CalendarHoliday', 'SlaRule', 'SlaEscalationRule'],
    skips: [],
    parity: 'exact',
    summary:
      'Calendars and profiles are upserted by id and each calendar\u2019s holidays are replaced; SLA rules and escalations are upserted and the ones the snapshot does not name are deleted. Priority matrix rows are upserted by impact+urgency and never deleted.',
  },
  catalog: {
    domain: 'catalog',
    mode: 'upsert',
    writes: ['Service', 'FormVersion'],
    deletes: [],
    skips: [],
    parity: 'hash',
    summary:
      'Services and form versions are upserted against the snapshot\u2019s catalog state hash; a catalog that moved since the snapshot was captured is refused instead of merged.',
  },
  templates: {
    domain: 'templates',
    mode: 'upsert',
    writes: ['ResponseTemplate', 'Playbook'],
    deletes: [],
    skips: [],
    parity: 'set',
    summary:
      'Shared response templates and playbooks are upserted by id; personal (owner-scoped) rows are never touched.',
  },
});

export function configApplyContractOf(
  domain: ConfigApplyDomain,
): ConfigApplyContract {
  return configApplyContracts[domain];
}

/** The contract as the API serves it: stable order, no functions. */
export function describeConfigApplyContract(): {
  readonly domains: readonly ConfigApplyContract[];
  readonly scopePolicy: string;
  readonly parityPolicy: string;
} {
  return Object.freeze({
    domains: configApplyDomains.map((domain) => configApplyContracts[domain]),
    // W3.29 (`BA-config-versioning-06`): the contract only applies to domains that
    // are in scope - a replace domain outside the scope is not a delete, it is not
    // touched at all.
    scopePolicy:
      'A domain is applied only when it is inside the effective scope: the snapshot’s own scope intersected with the configured one. Out-of-scope domains are never written, never replaced, and not verified.',
    parityPolicy:
      'Every activation verifies its own writes through the same transaction before the version is promoted, for the in-scope domains only; a mismatch rolls the transaction back and answers 409 CONFIG_APPLY_PARITY_MISMATCH.',
  });
}
