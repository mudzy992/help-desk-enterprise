import type { ConfigApplyDomain } from './config-apply-contract';
import { isConfigApplyDomainInScope } from './config-versioning-scopes';
import type { ConfigSnapshot } from './config-versioning.types';

/**
 * W3.33 (`BA-config-versioning-11`): a row the snapshot carries must be applied or
 * the activation must refuse - it may not disappear.
 *
 * Several apply phases walked the snapshot and used `if (current === undefined)
 * continue`. The row simply did not make it into the materialised snapshot, parity
 * compared **applied against live** (both without it) and therefore agreed, and the
 * version was promoted ACTIVE while quietly holding less configuration than it said
 * it did. The operator saw "activated", the audit trail saw "activated", and the only
 * trace of the missing half was a behaviour nobody could explain.
 *
 * This checker is the missing question: "is every row the snapshot carries present in
 * what the apply produced?" It is deliberately a **presence** check, not a value
 * check - values are parity's job (`W3.28`) - and it runs after the apply, inside the
 * same transaction, before the promotion, so a silent drop rolls everything back and
 * surfaces as `409 CONFIG_APPLY_INCOMPLETE` naming the rows.
 */
export type UnappliedSnapshotRow = {
  readonly domain: ConfigApplyDomain;
  readonly path: string;
  readonly code: string;
};

export function findUnappliedSnapshotRows(
  desired: ConfigSnapshot,
  applied: ConfigSnapshot,
  domains: readonly ConfigApplyDomain[],
): readonly UnappliedSnapshotRow[] {
  const issues: UnappliedSnapshotRow[] = [];
  if (isConfigApplyDomainInScope(domains, 'routing')) {
    compare('routing', 'routing.rules', keyed(desired.routing.rules), keyed(applied.routing.rules), issues);
  }
  if (isConfigApplyDomainInScope(domains, 'sla')) {
    compare('sla', 'sla.calendars', keyed(desired.sla.calendars), keyed(applied.sla.calendars), issues);
    compare('sla', 'sla.profiles', keyed(desired.sla.profiles), keyed(applied.sla.profiles), issues);
    compare('sla', 'sla.rules', keyed(desired.sla.rules), keyed(applied.sla.rules), issues);
    compare('sla', 'sla.escalations', keyed(desired.sla.escalations), keyed(applied.sla.escalations), issues);
    // The priority matrix has no stable id across environments; its natural key is
    // the pair the upsert uses (`W3.28`).
    compare(
      'sla',
      'sla.priorityMatrix',
      keyed(desired.sla.priorityMatrix.map(matrixKey)),
      keyed(applied.sla.priorityMatrix.map(matrixKey)),
      issues,
    );
  }
  if (isConfigApplyDomainInScope(domains, 'catalog')) {
    compare('catalog', 'catalog.services', keyed(desired.catalog.services), keyed(applied.catalog.services), issues);
    compare('catalog', 'forms.versions', keyed(desired.forms.versions), keyed(applied.forms.versions), issues);
  }
  if (isConfigApplyDomainInScope(domains, 'templates')) {
    compare(
      'templates',
      'templates.responseTemplates',
      keyed(desired.templates?.responseTemplates ?? []),
      keyed(applied.templates?.responseTemplates ?? []),
      issues,
    );
    compare(
      'templates',
      'templates.playbooks',
      keyed(desired.templates?.playbooks ?? []),
      keyed(applied.templates?.playbooks ?? []),
      issues,
    );
  }
  return issues;
}

function keyed<T extends { readonly id: string }>(rows: readonly T[]): readonly { readonly id: string }[] {
  return rows.map((row) => ({ id: row.id }));
}

/** `IMPACT:URGENCY` - the pair `apply-sla-snapshot` upserts on. */
function matrixKey(row: {
  readonly impact: string;
  readonly urgency: string;
}): { readonly id: string } {
  return { id: `${row.impact}:${row.urgency}` };
}

function compare(
  domain: ConfigApplyDomain,
  path: string,
  desired: readonly { readonly id: string }[],
  applied: readonly { readonly id: string }[],
  issues: UnappliedSnapshotRow[],
): void {
  const appliedIds = new Set(applied.map((row) => row.id));
  for (const row of desired) {
    if (appliedIds.has(row.id)) {
      continue;
    }
    issues.push({
      domain,
      path: `${path}.${row.id}`,
      code: `ROW_NOT_APPLIED_${domain.toUpperCase()}`,
    });
  }
}
