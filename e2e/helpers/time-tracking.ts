import type { ApiClient } from './api-client';

export type ActiveTimer = {
  readonly timeLogId: string;
  readonly ticketId: string;
  readonly ticketNumber: string;
  readonly startedAt: string;
};

type ActiveTimerResponse = { readonly timer: ActiveTimer | null };

/**
 * Stops the caller's running timer, if there is one (idempotent).
 *
 * Why this exists — spec 14 of the third real run (2026-10-05, run `37353690845`):
 * only one timer may run per agent, so the *first* `time-start` of the spec
 * opens the "switch?" dialog when a timer is already running, and the header
 * still shows the old ticket (`T-000162` while the spec expected `T-000164`).
 * The stale timer came from the earlier run, which failed between `time-start`
 * and `time-stop`; Playwright's retry made it worse, because the retry inherited
 * the timer the first attempt left behind.
 *
 * `globalSetup` clears what a previous run left (all three actors); spec 14
 * clears its own actor again before starting, so a failed attempt cannot poison
 * its retry.
 */
export async function stopRunningTimer(api: ApiClient): Promise<ActiveTimer | null> {
  const active = await api.requestJson<ActiveTimerResponse>('/me/active-timer');
  if (active.timer === null) {
    return null;
  }
  await api.requestJson(`/tickets/${active.timer.ticketId}/time-logs/${active.timer.timeLogId}/stop`, {
    method: 'POST',
    body: JSON.stringify({ reason: 'MANUAL' }),
  });
  return active.timer;
}

/*
  2026-12-11 (`14-time-tracking`, `TIME_LOG_OVERLAP`): the manual entry needs a
  time slot that is **free**, and the old spec chose it from the wall clock alone
  (`now − 3 days`), shifted only by `testInfo.retry` — inside one run.

  The server refuses an entry that intersects *any* row of the same person, on any
  ticket (`findOverlappingTimeLog`), and it is right to: two overlapping segments are
  a data error, not a UX preference. The dialog even shows it as a controlled state
  (`tickets.timeTracking.errors.overlap`) and stays open. What was not controlled was
  the *fixture*: a previous run's manual row sits exactly in that 30-minute window,
  because every run of the spec computes the same slot, and nothing deletes the row
  between runs. A new run starts with `retry = 0`, so the retry shift never applies —
  run 48779369322 (triage, `retries=0`) failed 37 s in with a 409 for that reason.

  Two things fix the class:
    1. the slot is derived from the **run**, not from the clock (this module), and
    2. the spec treats a refusal as what it is — a state to move past — and deletes its
       own row when it is done (the spec does that; this module only chooses slots).
*/
export const manualSlotBounds = Object.freeze({
  /** At least 36 h back: outside the 24 h window the report pack reads. */
  minimumMinutesBack: 36 * 60,
  /** 24 h of distinct slots per run, so two runs rarely pick the same one. */
  spanMinutes: 24 * 60,
  /** Each retry walks 30 min further back, in the same free direction. */
  stepMinutes: 30,
  /** One attempt plus three moves: 1.5 h of travel, still inside the 3-day limit. */
  maximumAttempts: 4,
});

/** FNV-1a over the run id: stable per run, different between runs, no dependencies. */
function stableHash(seed: string): number {
  let hash = 0x811c9dc5;
  for (let index = 0; index < seed.length; index += 1) {
    hash ^= seed.charCodeAt(index);
    hash = Math.imul(hash, 0x01000193) >>> 0;
  }
  return hash >>> 0;
}

/**
 * The manual entry's start for **this** run and attempt.
 *
 * `runId` is `GITHUB_RUN_ID` in CI; outside CI (a laptop) it falls back to the
 * start of the day, so repeated local runs still spread out over the 24 h window.
 * Attempts move *backwards*, never towards "now": staying away from today keeps the
 * slot out of the report window and out of the running timer.
 */
export function manualSlotForRun(input: {
  readonly now: Date;
  readonly runId?: string | null;
  readonly attempt?: number;
}): Date {
  const runId = (input.runId ?? '').trim();
  const seed = runId === '' ? String(Math.floor(input.now.getTime() / 60_000)) : runId;
  const attempt = Math.min(
    Math.max(0, Math.trunc(input.attempt ?? 0)),
    manualSlotBounds.maximumAttempts - 1,
  );
  const rawMinutesBack =
    manualSlotBounds.minimumMinutesBack + (stableHash(seed) % manualSlotBounds.spanMinutes);
  // Round down to the next 30-minute boundary: two runs that collide land on the
  // *same* slot instead of overlapping slots, so the retry can step past it.
  const minutesBack =
    Math.floor(rawMinutesBack / manualSlotBounds.stepMinutes) * manualSlotBounds.stepMinutes +
    attempt * manualSlotBounds.stepMinutes;
  const start = new Date(input.now.getTime() - minutesBack * 60_000);
  start.setSeconds(0, 0);
  return start;
}

/** Does a refused response name the overlap code? */
export function isTimeLogOverlap(body: string): boolean {
  return body.includes('TIME_LOG_OVERLAP');
}

/** Soft-deletes one time log; `reason` is required by the API. */
export async function deleteTimeLogEntry(
  api: ApiClient,
  ticketId: string,
  timeLogId: string,
  reason: string,
): Promise<void> {
  await api.requestJson(`/tickets/${ticketId}/time-logs/${timeLogId}`, {
    method: 'DELETE',
    body: JSON.stringify({ reason }),
  });
}
