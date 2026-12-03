import { configApplyDomains, type ConfigApplyDomain } from './config-apply-contract';
import {
  configVersioningScopeValues,
  configVersioningScopes,
} from './config-versioning.constants';

/**
 * W3.29 (`BA-config-versioning-06`): a scope was recorded in the snapshot, checked
 * by validation, and then ignored by everything that matters.
 *
 * `collectConfigSnapshot` read every table whatever the scope said,
 * `applyConfigSnapshot` wrote every domain whatever the scope said, and parity
 * verified every domain. An installation that only versions `settings` still had
 * its routing rules **replaced** by an activation (routing is a replace domain),
 * and a package exported from a full environment applied its catalog on a
 * settings-only installation.
 *
 * The rule is now one rule, in one place:
 *
 * - a scope maps to the apply domains it owns;
 * - the **effective** scope of an activation is the intersection of what the
 *   snapshot carries and what this installation is configured to manage. The
 *   intersection, not either side alone: a snapshot captured with `settings` only
 *   has an empty routing section, so applying it under a wider configuration would
 *   delete every rule; a package captured elsewhere may carry domains this
 *   installation does not manage at all.
 * - collect, validate, diff, apply and parity all ask this module.
 */
const domainsByScope: Readonly<Record<string, readonly ConfigApplyDomain[]>> =
  Object.freeze({
    [configVersioningScopes.settings]: ['settings'],
    [configVersioningScopes.routing]: ['routing'],
    [configVersioningScopes.sla]: ['sla'],
    [configVersioningScopes.serviceCatalog]: ['catalog'],
    [configVersioningScopes.serviceForms]: ['catalog'],
    [configVersioningScopes.templates]: ['templates'],
  });

export function isConfigVersioningScope(scope: string): boolean {
  return (configVersioningScopeValues as readonly string[]).includes(scope);
}

/** The apply domains a scope set owns, in the contract's stable order. */
export function configApplyDomainsForScopes(
  scopes: Iterable<string>,
): readonly ConfigApplyDomain[] {
  const owned = new Set<ConfigApplyDomain>();
  for (const scope of scopes) {
    for (const domain of domainsByScope[scope] ?? []) {
      owned.add(domain);
    }
  }
  return configApplyDomains.filter((domain) => owned.has(domain));
}

/**
 * What an activation may actually touch: the snapshot's own scope intersected with
 * the configured one. Unknown scope names are dropped, never widened.
 */
export function effectiveConfigVersioningScopes(input: {
  readonly snapshotScopes: Iterable<string>;
  readonly configuredScopes: Iterable<string>;
}): readonly string[] {
  const configured = new Set(input.configuredScopes);
  const effective = new Set<string>();
  for (const scope of input.snapshotScopes) {
    if (configured.has(scope) && isConfigVersioningScope(scope)) {
      effective.add(scope);
    }
  }
  return [...effective].sort();
}

/** Kept apart from the scope list: a domain is applied or it is not. */
export function isConfigApplyDomainInScope(
  domains: Iterable<ConfigApplyDomain>,
  domain: ConfigApplyDomain,
): boolean {
  for (const candidate of domains) {
    if (candidate === domain) return true;
  }
  return false;
}
