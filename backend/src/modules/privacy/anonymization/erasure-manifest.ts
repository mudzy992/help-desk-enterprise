/*
  W3.13 (`BA-privacy-02`): an erasure that stops mid-flight must be able to say
  *where* it stopped, and the next run must continue from there instead of
  guessing.

  Until now `AnonymizationService.execute` was one `try` around the whole
  inventory: the service's steps are individually idempotent, so a crash simply
  re-ran everything, and a failure after several destructive phases produced
  `FAILED` — a status that claims nothing was done. The subject could therefore
  sit in a state that is neither "anonymized" nor "untouched" (sessions deleted,
  memberships removed, some texts scrubbed), and neither the retry nor the report
  proved completeness.

  This module is the durable skeleton the audit asked for: one row per phase,
  written *before* the phase runs and closed after it, plus an outcome that names
  what actually happened. It is deliberately free of Prisma types so the resume
  behaviour can be tested without a database — `erasure-manifest.spec.ts`.
*/

/** The phases of an erasure, in the only order they may run. */
export const erasureStepKeys = [
  /** Blockers, super-admin invariant and the ticket inventory snapshot. Reads only. */
  'guard',
  /** The inventory walk: ticket texts, attachments, personal rows, mentions, reports, directory. */
  'content',
  /** Audit-log redaction for the subject. */
  'audit',
  /** The `User` row and the rows around it, in one transaction. */
  'finalize',
  /** Principal-context cache pointer and socket revocation, after the commit. */
  'principal-context',
  /** The erasure ledger append (durable copy of what was erased). */
  'ledger',
  /** Re-reads the cheapest "is anything still there" counters and refuses to claim completeness. */
  'reconcile',
] as const;

export type ErasureStepKey = (typeof erasureStepKeys)[number];

export const erasureStepStatuses = ['RUNNING', 'COMPLETED', 'FAILED'] as const;
export type ErasureStepStatus = (typeof erasureStepStatuses)[number];

export interface ErasureStepRecord {
  readonly stepKey: string;
  readonly status: string;
  readonly attempts: number;
  readonly detail?: unknown;
  readonly error?: string | null;
}

export interface ErasureStepOutcome {
  readonly stepKey: ErasureStepKey;
  readonly status: ErasureStepStatus;
  readonly attempts: number;
  readonly detail?: unknown;
  readonly error?: string | null;
}

/** The terminal erasure status this manifest justifies. */
export type ErasureOutcome =
  | { readonly status: 'COMPLETED'; readonly failedStep: null }
  | { readonly status: 'PARTIAL'; readonly failedStep: ErasureStepKey; readonly completed: readonly ErasureStepKey[] }
  | { readonly status: 'FAILED'; readonly failedStep: ErasureStepKey | null; readonly completed: readonly ErasureStepKey[] };

/**
 * Which phases a run still has to execute.
 *
 * A `COMPLETED` row is skipped: its work is done and recorded, and re-running it
 * would re-report counts it already reported. Anything else — a phase that never
 * started, one that failed, or one that was interrupted while `RUNNING` (the
 * process died between the two writes) — runs again. Every handler is idempotent,
 * so replaying an interrupted phase is safe; the manifest only promises that the
 * *completed* ones are not repeated.
 */
export function planErasureSteps(
  existing: readonly ErasureStepRecord[],
): { readonly toRun: readonly ErasureStepKey[]; readonly completed: readonly ErasureStepKey[] } {
  const completed = new Set(
    existing.filter((step) => step.status === 'COMPLETED').map((step) => step.stepKey),
  );
  return {
    toRun: erasureStepKeys.filter((key) => !completed.has(key)),
    completed: erasureStepKeys.filter((key) => completed.has(key)),
  };
}

/**
 * The status the report must carry.
 *
 * `COMPLETED` requires **every** phase closed as `COMPLETED` — a phase may not be
 * forgotten, and `reconcile` may not be skipped. A failure after at least one
 * phase closed is `PARTIAL`: something was erased, the record says which phases
 * hold, and the next run continues from the failed one. A failure before anything
 * closed is `FAILED`, the old meaning.
 */
export function resolveErasureOutcome(steps: readonly ErasureStepRecord[]): ErasureOutcome {
  const byKey = new Map(steps.map((step) => [step.stepKey, step]));
  const completed = erasureStepKeys.filter((key) => byKey.get(key)?.status === 'COMPLETED');
  const failedKey = erasureStepKeys.find((key) => byKey.get(key)?.status === 'FAILED') ?? null;
  const missing = erasureStepKeys.filter((key) => byKey.get(key)?.status !== 'COMPLETED');
  if (missing.length === 0) {
    return { status: 'COMPLETED', failedStep: null };
  }
  if (completed.length === 0) {
    return { status: 'FAILED', failedStep: failedKey, completed: [] };
  }
  return {
    status: 'PARTIAL',
    failedStep: failedKey ?? missing[0]!,
    completed,
  };
}

/** Detail payloads of the closed phases, merged into the final report. */
export function mergeStepDetails(
  steps: readonly ErasureStepRecord[],
  stepKey: ErasureStepKey,
): Record<string, unknown> {
  const detail = steps.find((step) => step.stepKey === stepKey)?.detail;
  return typeof detail === 'object' && detail !== null && !Array.isArray(detail)
    ? (detail as Record<string, unknown>)
    : {};
}

export interface ErasureStepStore {
  load(erasureId: string): Promise<readonly ErasureStepRecord[]>;
  markRunning(erasureId: string, stepKey: ErasureStepKey): Promise<void>;
  markCompleted(erasureId: string, stepKey: ErasureStepKey, detail: unknown): Promise<void>;
  markFailed(erasureId: string, stepKey: ErasureStepKey, error: string): Promise<void>;
}

export type ErasureStepHandler = () => Promise<unknown>;

export interface ErasureSagaResult {
  readonly outcome: ErasureOutcome;
  /** Phases this run executed (not the ones it resumed past). */
  readonly executed: readonly ErasureStepKey[];
  readonly details: Readonly<Record<string, Record<string, unknown>>>;
  readonly error: string | null;
}

/**
 * Runs the phases that are still owed, in order, and returns what the erasure row
 * must say afterwards.
 *
 * The first failure stops the run — later phases depend on earlier ones, and
 * `finalize` must never run after a phase that already failed — but everything
 * closed before it stays closed, which is what makes the record honest and the
 * retry cheap.
 */
export async function runErasureSaga(input: {
  readonly store: ErasureStepStore;
  readonly erasureId: string;
  readonly handlers: Readonly<Partial<Record<ErasureStepKey, ErasureStepHandler>>>;
  readonly onPhaseCompleted?: (stepKey: ErasureStepKey, detail: unknown) => Promise<void> | void;
}): Promise<ErasureSagaResult> {
  const before = await input.store.load(input.erasureId);
  const { toRun } = planErasureSteps(before);
  const executed: ErasureStepKey[] = [];
  let error: string | null = null;
  let stopped = false;
  for (const stepKey of toRun) {
    if (stopped) break;
    const handler = input.handlers[stepKey];
    if (handler === undefined) {
      // A phase with no handler is a programming error, not a business failure;
      // it must still be recorded, otherwise the outcome would claim completeness.
      const message = `missing_handler:${stepKey}`;
      await input.store.markFailed(input.erasureId, stepKey, message);
      error = message;
      stopped = true;
      break;
    }
    await input.store.markRunning(input.erasureId, stepKey);
    try {
      const detail = await handler();
      await input.store.markCompleted(input.erasureId, stepKey, detail ?? {});
      executed.push(stepKey);
      if (input.onPhaseCompleted !== undefined) await input.onPhaseCompleted(stepKey, detail ?? {});
    } catch (failure) {
      const message = failure instanceof Error ? failure.message : String(failure);
      await input.store.markFailed(input.erasureId, stepKey, message);
      error = message;
      stopped = true;
    }
  }
  const after = await input.store.load(input.erasureId);
  const details = Object.fromEntries(
    erasureStepKeys.map((key) => [key, mergeStepDetails(after, key)]),
  );
  return { outcome: resolveErasureOutcome(after), executed, details, error };
}
