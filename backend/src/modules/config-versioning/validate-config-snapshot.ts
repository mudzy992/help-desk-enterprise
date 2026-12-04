import type { SettingsRegistry } from '../settings/settings.types';
import { configVersioningScopes } from './config-versioning.constants';
import type {
  ConfigSnapshot,
  ConfigValidationIssue,
  ConfigVersioningConfiguration,
} from './config-versioning.types';
import { validateFormsSnapshot } from './validate-forms-snapshot';
import { validateRoutingSnapshot } from './validate-routing-snapshot';
import { validateSettingsSnapshot } from './validate-settings-snapshot';
import { validateSlaSnapshot } from './validate-sla-snapshot';
import { validateCatalogDomainSnapshot } from './validate-catalog-domain-snapshot';
import { configApplyDomains } from './config-apply-contract';
import { configApplyDomainsForScopes } from './config-versioning-scopes';

/**
 * The invariants nothing can waive, because applying a catalog that violates them
 * corrupts state rather than merely changing it.
 *
 * W3.30 (`BA-config-versioning-03`): routing coverage left this set. It is a policy
 * check with a switch of its own (`requireCoverage`), not a structural invariant,
 * and keeping it here would have made the break-glass path dead code for the one
 * class of issue operators actually need it for. Scoped like everything else
 * (`W3.29`): a domain outside the effective scope is not applied, so its invariants
 * cannot block the activation either.
 */
export function validateMandatoryConfigSnapshot(
  snapshot: ConfigSnapshot,
  scopesOverride?: readonly string[],
): readonly ConfigValidationIssue[] {
  const domains =
    scopesOverride === undefined
      ? configApplyDomains
      : configApplyDomainsForScopes(scopesOverride);
  const catalogInScope = domains.some((domain) => domain === 'catalog');
  return catalogInScope ? deduplicateIssues(validateCatalogDomainSnapshot(snapshot)) : [];
}

export function validateConfigSnapshot(
  snapshot: ConfigSnapshot,
  registry: SettingsRegistry,
  configuration: ConfigVersioningConfiguration,
  /** W3.29: the effective scope of this activation (defaults to the configured one). */
  scopesOverride?: readonly string[],
): readonly ConfigValidationIssue[] {
  const scopes = new Set(scopesOverride ?? configuration.scopes);
  const issues: ConfigValidationIssue[] = [
    ...validateMandatoryConfigSnapshot(snapshot, [...scopes]),
  ];
  // W3.30 (`BA-config-versioning-03`): validation is **always** computed. The
  // `validationEnabled` switch used to return here with mandatory checks only,
  // which made `validate` answer "valid" for a snapshot nobody had looked at,
  // promoted the DRAFT to VALIDATED, and let a destructive apply through
  // unverified. The switch now only describes whether the automatic pre-check runs
  // on create/import; it can never turn the gate off.
  if (scopes.has(configVersioningScopes.settings)) {
    issues.push(...validateSettingsSnapshot(snapshot, registry));
  }
  if (scopes.has(configVersioningScopes.routing)) {
    issues.push(...validateRoutingSnapshot(snapshot));
  }
  if (scopes.has(configVersioningScopes.sla)) {
    issues.push(...validateSlaSnapshot(snapshot));
  }
  if (
    scopes.has(configVersioningScopes.serviceForms) ||
    scopes.has(configVersioningScopes.serviceCatalog)
  ) {
    issues.push(...validateFormsSnapshot(snapshot));
  }
  return deduplicateIssues(issues);
}

function deduplicateIssues(
  issues: readonly ConfigValidationIssue[],
): readonly ConfigValidationIssue[] {
  const seen = new Set<string>();
  return issues.filter((issue) => {
    const key = `${issue.code}\u0000${issue.path}`;
    if (seen.has(key)) {
      return false;
    }
    seen.add(key);
    return true;
  });
}
