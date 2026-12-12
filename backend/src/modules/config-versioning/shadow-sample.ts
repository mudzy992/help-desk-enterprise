import type {
  ConfigShadowCoverage,
  ConfigShadowCoverageDimension,
  ShadowTicketSample,
} from './config-versioning.types';

/**
 * W3.91 (`BA-config-versioning-18`): the shadow sample was the last 200 rows of one
 * `ORDER BY createdAt DESC` - a sample of **time**, not of **configuration**.
 *
 * Routing resolves through an OU ancestor chain and took its service from the ticket;
 * SLA resolves by priority and service. So the run only ever proved something about
 * the combinations that happened to appear in the newest 200 tickets. A rule for a
 * service nobody opened in that window was not "unchanged", it was **unexamined** -
 * and the report still said `0 mismatches, accepted`, which is the one thing a proof
 * must not do.
 *
 * Two changes, both cheap:
 *
 * 1. the sample is **stratified** over `originUnitId|serviceId|priority` - the exact
 *    inputs the two resolvers read - so a scarce stratum gets represented instead of
 *    being drowned by a busy one;
 * 2. what the sample **covered** is measured and stored, so "we only looked at two
 *    services" is a number in the evidence rather than an assumption.
 *
 * Nothing here reads ticket content: a stratum is three identifiers, and the coverage
 * report is counts.
 */

/** The identity of a stratum: exactly what routing and SLA resolution depend on. */
export function shadowStratumKey(ticket: ShadowTicketSample): string {
  return `${ticket.originUnitId}|${ticket.serviceId}|${ticket.priority}`;
}

/**
 * Round-robin over the strata, newest-first inside each of them.
 *
 * One ticket per stratum per pass, so the second ticket of a large stratum cannot
 * take the place of the only ticket of a small one. Deterministic for a given window
 * (the query's order is the tie-break), which is what makes a stored run reproducible
 * from the same data. When the window is smaller than the requested size, everything
 * is returned: the sample is the window.
 */
export function selectStratifiedShadowSample<T extends ShadowTicketSample>(
  window: readonly T[],
  size: number,
): readonly T[] {
  if (size <= 0 || window.length === 0) {
    return [];
  }
  if (window.length <= size) {
    return [...window];
  }
  const strata = new Map<string, T[]>();
  for (const ticket of window) {
    const key = shadowStratumKey(ticket);
    const bucket = strata.get(key);
    if (bucket === undefined) {
      strata.set(key, [ticket]);
    } else {
      bucket.push(ticket);
    }
  }
  const queues = [...strata.values()];
  const selected: T[] = [];
  let pass = 0;
  while (selected.length < size) {
    let added = 0;
    for (const queue of queues) {
      const ticket = queue[pass];
      if (ticket === undefined) {
        continue;
      }
      selected.push(ticket);
      added += 1;
      if (selected.length === size) {
        break;
      }
    }
    if (added === 0) {
      // Every queue is exhausted, which can only happen when `size` exceeds the
      // window - already handled above. Kept as a guard against an infinite loop.
      break;
    }
    pass += 1;
  }
  return selected;
}

function ratio(covered: number, total: number): number {
  if (total === 0) {
    return 0;
  }
  return Math.round((covered / total) * 10_000) / 10_000;
}

function dimension(
  window: readonly ShadowTicketSample[],
  sample: readonly ShadowTicketSample[],
  read: (ticket: ShadowTicketSample) => string,
): ConfigShadowCoverageDimension {
  const inWindow = new Set(window.map(read));
  const inSample = new Set(sample.map(read));
  let covered = 0;
  for (const value of inSample) {
    if (inWindow.has(value)) {
      covered += 1;
    }
  }
  return { strata: inWindow.size, covered, ratio: ratio(covered, inWindow.size) };
}

/**
 * Coverage of the sample against the window it was drawn from.
 *
 * The full-stratum ratio is the strict one (a combination is covered only when the
 * sample holds a ticket with **all three** values), and the per-dimension ratios say
 * *which* part of the space was missed - "services: 3/12" reads differently from
 * "priorities: 4/4".
 */
export function measureShadowCoverage(
  window: readonly ShadowTicketSample[],
  sample: readonly ShadowTicketSample[],
): ConfigShadowCoverage {
  const strataInWindow = new Set(window.map(shadowStratumKey));
  const strataInSample = new Set(sample.map(shadowStratumKey));
  let coveredStrata = 0;
  for (const key of strataInSample) {
    if (strataInWindow.has(key)) {
      coveredStrata += 1;
    }
  }
  return {
    windowSize: window.length,
    strata: strataInWindow.size,
    coveredStrata,
    ratio: ratio(coveredStrata, strataInWindow.size),
    dimensions: {
      originUnit: dimension(window, sample, (ticket) => ticket.originUnitId),
      service: dimension(window, sample, (ticket) => ticket.serviceId),
      priority: dimension(window, sample, (ticket) => ticket.priority),
    },
  };
}
