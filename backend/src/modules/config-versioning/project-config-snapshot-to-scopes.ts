import type { ConfigApplyDomain } from './config-apply-contract';
import { isConfigApplyDomainInScope } from './config-versioning-scopes';
import type { ConfigSnapshot } from './config-versioning.types';

/**
 * W3.29 (`BA-config-versioning-06`): a diff has to answer the question the
 * activation will actually face.
 *
 * Out-of-scope domains are not applied, so listing their differences is noise at
 * best and a false promise at worst: the screen would say "12 routing changes"
 * for an installation that manages `settings` only. The projection empties those
 * sections (and the two catalog-only sections) so the diff, the shadow computation
 * and the preflight plan describe exactly the domains the apply will touch.
 */
export function projectConfigSnapshotToScopes(
  snapshot: ConfigSnapshot,
  domains: readonly ConfigApplyDomain[],
): ConfigSnapshot {
  const settings = isConfigApplyDomainInScope(domains, 'settings');
  const routing = isConfigApplyDomainInScope(domains, 'routing');
  const sla = isConfigApplyDomainInScope(domains, 'sla');
  const catalog = isConfigApplyDomainInScope(domains, 'catalog');
  const templates = isConfigApplyDomainInScope(domains, 'templates');
  const { templates: snapshotTemplates, ...rest } = snapshot;
  return {
    ...rest,
    settings: settings ? snapshot.settings : {},
    routing: routing
      ? snapshot.routing
      : {
          rules: [],
          configuration: {
            unroutedQueueEnabled: false,
            unroutedQueueOwnerRole: '',
            requireCoverage: false,
          },
        },
    sla: sla
      ? snapshot.sla
      : { calendars: [], profiles: [], rules: [], escalations: [], priorityMatrix: [] },
    catalog: catalog ? snapshot.catalog : { services: [] },
    forms: catalog ? snapshot.forms : { versions: [] },
    // W3.80 (`BA-clog-16`): an out-of-scope section is **absent**, not `undefined`.
    // `JSON.stringify` drops an undefined property silently, so the payload the diff
    // measured would not be the payload that got stored - and a writer that refuses
    // `undefined` refuses it here rather than at the column. `apply-config-snapshot.ts`
    // omits the same section the same way.
    ...(templates && snapshotTemplates !== undefined ? { templates: snapshotTemplates } : {}),
  };
}
