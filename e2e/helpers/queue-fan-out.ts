/*
  Reading the integration queue from a browser spec (2026-12-02, nightly 46697564948).

  `04-realtime-notifications` used to ask the queue one question: *does page one of
  PENDING, PROCESSING or COMPLETED already contain an EMAIL or EDGE_EVENT row?*
  That question is wrong in two directions at once.

  **It reports the wrong failure.** The spec's claim is "creating a ticket leaves a
  fan-out job". A job that was created and then failed its delivery (an exhausted
  SMTP quota, a missing provider credential on the nightly stack) or was skipped
  (notification e-mail closed on a pull request) still proves the fan-out — but it
  is invisible to those three statuses, so the run reads "no fan-out at all" and
  blames the product for a queue state. The admin list exposes seven statuses
  (`integrationQueueAdminStatuses`); all seven are evidence.

  **It can pass without this ticket.** Any old EMAIL/EDGE_EVENT row on page one
  satisfies it, so a run that never produced a job for the ticket created three
  lines earlier can still be green. Scoping to `createdAt >= startedAt` makes the
  ticket the subject of the assertion instead of the stack's history.

  The helpers are pure so they can be tested without a stack — `unit/queue-fan-out.spec.ts`
  runs in the E2E job before Playwright ever touches the network.
*/

/** The statuses the admin list accepts (`integrationQueueAdminStatuses`). */
export const queueAdminStatuses = [
  'PENDING',
  'PROCESSING',
  'COMPLETED',
  'PUBLISHED_BEST_EFFORT',
  'SKIPPED',
  'FAILED',
  'DLQ',
] as const;

/** Fan-out leaves a notification job of one of these types. */
export const fanOutJobTypes = ['EMAIL', 'EDGE_EVENT'] as const;

export interface QueueJobRow {
  readonly type: string;
  readonly status?: string;
  readonly createdAt: string;
}

function createdAtMilliseconds(job: QueueJobRow): number | null {
  const value = Date.parse(job.createdAt);
  return Number.isNaN(value) ? null : value;
}

/** Jobs created at or after `sinceIso`; unparseable timestamps are kept (never silently dropped). */
export function jobsSince<T extends QueueJobRow>(jobs: readonly T[], sinceIso: string): readonly T[] {
  const since = Date.parse(sinceIso);
  if (Number.isNaN(since)) {
    return jobs;
  }
  return jobs.filter((job) => {
    const created = createdAtMilliseconds(job);
    return created === null || created >= since;
  });
}

/** The assertion of spec 04: a fan-out job for the ticket this run created. */
export function hasFanOutJob(
  jobs: readonly QueueJobRow[],
  sinceIso: string,
  types: readonly string[] = fanOutJobTypes,
): boolean {
  return jobsSince(jobs, sinceIso).some((job) => types.includes(job.type));
}

/**
 * What the queue actually holds since `sinceIso`, in the operator's terms:
 * `EMAIL 2 (FAILED 2); WEBHOOK 1 (PENDING 1)`. Used as the poll message so the
 * nightly annotation names the state instead of "expected true, received false".
 */
export function describeQueueState(jobs: readonly QueueJobRow[], sinceIso: string): string {
  const relevant = jobsSince(jobs, sinceIso);
  if (relevant.length === 0) {
    return 'no job at all was created since the start of this test';
  }
  const byType = new Map<string, Map<string, number>>();
  for (const job of relevant) {
    const statuses = byType.get(job.type) ?? new Map<string, number>();
    const status = job.status ?? 'UNKNOWN';
    statuses.set(status, (statuses.get(status) ?? 0) + 1);
    byType.set(job.type, statuses);
  }
  return [...byType.entries()]
    .sort(([left], [right]) => left.localeCompare(right))
    .map(([type, statuses]) => {
      const total = [...statuses.values()].reduce((sum, count) => sum + count, 0);
      const breakdown = [...statuses.entries()]
        .sort(([left], [right]) => left.localeCompare(right))
        .map(([status, count]) => `${status} ${count}`)
        .join(', ');
      return `${type} ${total} (${breakdown})`;
    })
    .join('; ');
}

/** The settings a fan-out job depends on, in the order an operator reads them. */
export const fanOutPreconditionKeys = [
  'private.integrations.queue.enabled',
  'private.integrations.queue.typesCsv',
  'private.notifications.email.enabled',
  'private.addons.edge',
] as const;

export interface SettingEntry {
  readonly key: string;
  readonly value: unknown;
}

/**
 * One line naming the stack configuration a fan-out job needs, read from
 * `GET /settings`. A red `04` should say "queue disabled" or "e-mail channel
 * closed" instead of "expected true, received false"; on 2026-12-01 the annotation
 * carried neither.
 */
export function describeFanOutPreconditions(entries: readonly SettingEntry[]): string {
  const byKey = new Map(entries.map((entry) => [entry.key, entry.value]));
  return fanOutPreconditionKeys
    .map((key) => {
      const short = key.replace(/^private\./, '');
      if (!byKey.has(key)) return `${short}=<unset>`;
      const value = byKey.get(key);
      return `${short}=${typeof value === 'string' ? value : String(value)}`;
    })
    .join('; ');
}
