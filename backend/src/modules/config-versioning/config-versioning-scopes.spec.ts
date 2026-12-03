import {
  configApplyDomainsForScopes,
  effectiveConfigVersioningScopes,
  isConfigApplyDomainInScope,
} from './config-versioning-scopes';

/*
 * W3.29 (`BA-config-versioning-06`): scopes were recorded and validated, then
 * ignored by collect, apply and parity. These are the rules everything now asks
 * for, in one place.
 */
const all = ['settings', 'routing', 'sla', 'service_catalog', 'service_forms', 'templates'];

describe('config versioning scopes', () => {
  it('maps every scope to the apply domains it owns, in contract order', () => {
    expect(configApplyDomainsForScopes(all)).toEqual([
      'settings',
      'routing',
      'sla',
      'catalog',
      'templates',
    ]);
    expect(configApplyDomainsForScopes(['settings'])).toEqual(['settings']);
    // Both catalog scopes own the same domain, and neither duplicates it.
    expect(configApplyDomainsForScopes(['service_catalog', 'service_forms'])).toEqual([
      'catalog',
    ]);
    expect(configApplyDomainsForScopes(['templates', 'unknown'])).toEqual(['templates']);
  });

  it('takes the intersection: neither the snapshot nor the configuration can widen it', () => {
    const snapshot = effectiveConfigVersioningScopes({
      snapshotScopes: ['settings', 'routing'],
      configuredScopes: ['settings', 'sla'],
    });
    // `routing` is in the snapshot but not configured; `sla` is configured but the
    // snapshot does not carry it. Applying either side alone would be wrong: the
    // first would replace routing rules under a settings-only installation, the
    // second would touch a domain the snapshot says nothing about.
    expect(snapshot).toEqual(['settings']);
  });

  it('returns nothing when the two sides do not overlap, and says so instead of guessing', () => {
    expect(
      effectiveConfigVersioningScopes({
        snapshotScopes: ['templates'],
        configuredScopes: ['settings', 'routing'],
      }),
    ).toEqual([]);
    expect(configApplyDomainsForScopes([])).toEqual([]);
  });

  it('treats a domain as in scope only when it is named', () => {
    expect(isConfigApplyDomainInScope(['settings'], 'settings')).toBe(true);
    expect(isConfigApplyDomainInScope(['settings'], 'routing')).toBe(false);
    expect(isConfigApplyDomainInScope([], 'settings')).toBe(false);
  });
});
