import type { AdminConfigDomain } from './admin-config-realtime.types';

/*
  W2.62 (`BA-groups-10`): `AdminConfigChangeInterceptor` publishes
  `admin.config.updated` after **every** successful mutating request of a
  decorated controller. That is the right default — a write happened — but a
  request that wrote nothing must not wake every admin screen.

  A handler that discovers its write is a no-op says so on the request it
  already holds; the interceptor reads the marker after the handler resolved and
  skips the publish. The marker is internal to the process and per request, so
  the wire contract is unchanged: the client still gets the current resource.
*/

const unchangedDomainsKey = Symbol.for('helpdesk.admin-config.request.unchanged');

type MarkedRequest = { [unchangedDomainsKey]?: ReadonlySet<AdminConfigDomain> };

/**
 * `domains` defaults to every domain decorated on the handler/controller, which
 * is what a no-op wants. Naming domains is only useful when one part of a
 * multi-domain write did happen.
 */
export function markAdminConfigRequestUnchanged(
  request: object,
  domains?: readonly AdminConfigDomain[],
): void {
  const marked = request as MarkedRequest;
  const current = new Set<AdminConfigDomain>(marked[unchangedDomainsKey] ?? []);
  if (domains === undefined) {
    // `'*'` would need a union change; an empty set means "nothing was written",
    // which the interceptor reads as "skip every domain of this handler".
    current.clear();
    marked[unchangedDomainsKey] = current;
    return;
  }
  for (const domain of domains) {
    current.add(domain);
  }
  marked[unchangedDomainsKey] = current;
}

/** True when the handler declared that nothing was written. */
export function isAdminConfigRequestUnchanged(
  request: object,
  domain: AdminConfigDomain,
): boolean {
  const marked = (request as MarkedRequest)[unchangedDomainsKey];
  if (marked === undefined) return false;
  return marked.size === 0 || marked.has(domain);
}
