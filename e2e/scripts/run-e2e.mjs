/*
  Nightly run 44049572740 (2026-11-17): the stack went away in the middle of the
  full suite. `GET /health` had answered 200 in the Preflight ten minutes earlier,
  so the job started normally — and then the reverse proxy began answering its own
  HTML page ("Site not available", HTTP 503) to *both* the API and the app. Playwright
  kept walking the remaining spec files, each one burning its retries and its 90 s
  timeout, and the run ended 47 minutes later with 18 red tests that describe the
  outage, not the product. The only readable trace was a 62 KB failure summary.

  This wrapper runs `playwright test` as a child process while probing
  `$E2E_API_URL/health` in the background. After `E2E_STACK_FAILURES_TO_ABORT`
  consecutive failed probes (default 4 × 15 s ≈ 45 s of downtime — a rolling
  restart usually heals well inside that) it stops the run, prints a workflow
  annotation that names the outage, and writes `stack-watch.json`:

    { startedAt, finishedAt, apiUrl, aborted, threshold, intervalMs,
      outage: { firstAt, lastAt, durationMs, recovered } | null,
      probes: [ { at, ok, httpStatus, proxyPage, title, durationMs, error, dns, networkError } … ] }

  The file is uploaded with the report, so the outage *window* can be matched
  against the hosting layer's deploy/restart history. `E2E_STACK_WATCHDOG=off`
  turns the watchdog off (a local run against a machine that is still booting).

  Daily CI 47628140588 and PR run 47656632202 (2026-12-06): both were stopped by
  this watchdog while `api.desk.ba101.top:443` refused TCP connections
  (`UND_ERR_CONNECT_TIMEOUT`), and both times the stack answered again a few
  minutes later. The annotation already told the operator to re-run the workflow —
  that is a recovery the wrapper can perform itself. After an abort it now waits
  and runs the suite **once more** (`E2E_STACK_OUTAGE_RETRIES`, default 1,
  `E2E_STACK_OUTAGE_RETRY_DELAY_MS`, default 120 s), and only the retry decides
  the job: if the stack is still down, the run is red exactly as before. The
  verdict is never weakened, the outage is never hidden — `stack-watch.json` keeps
  `attempts[]` and the outage window of the attempt that was stopped.

  Exit code: the child's exit code, or 1 when the (last) attempt was aborted by
  the probe. A red job is still red — the wrapper only makes an infrastructure
  failure say so, and gives it one honest chance to heal.

  Daily CI 48820204800 (2026-12-11): `/health` was down for 50 minutes, the
  watchdog stopped Playwright at ~17:04 — and the step **never returned**. The job
  sat on `timeout-minutes: 90` and was finally `cancelled` at 17:39, which reads as
  "somebody stopped it", not as "the stack was gone". `results.json` was never
  written, so the run had no result at all.

  What the report from that run shows: the last failed probe is 17:03:56 (the probe
  that tripped the threshold — probes stop after an abort), and the job then sat for
  36 more minutes until the ceiling cancelled it. So the abort happened and *the
  wrapper did not leave*: it waits for the child's `exit` event, and nothing had
  ended that wait. Two bounds now make the outcome independent of *why*:

  - `settleAfterAbort`: after an abort, SIGKILL at the grace mark, and if the child
    is still there `E2E_STACK_ABORT_EXIT_MS` (default 15 s) later, stop waiting and
    leave with `EXIT_STACK_OUTAGE` (**86**);
  - `E2E_STACK_ATTEMPT_CEILING_MS` (default 75 min): one attempt that never trips
    the probe threshold — a stack that *flaps*, failing a few probes, answering,
    failing again — cannot run into the job's 90-minute ceiling either. The ceiling
    stops the attempt, and it is **final**: no retry, because a second 75-minute
    attempt would cross the job ceiling anyway.

  The CI step then reports `failure` with a named cause instead of a `cancelled`
  step on the ceiling. The root cause of that particular hang is not claimed here:
  the job's log was not retrievable and the artifact with `stack-watch.json` was not
  downloadable from the runner's storage, so the fix bounds the *outcome* it did
  show, not a reproduced defect.
*/

import { spawn } from 'node:child_process';
import { lookup } from 'node:dns/promises';
import { existsSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));
const projectRoot = path.resolve(here, '..');

const MAX_PROBES_KEPT = 60;

/**
 * Exit code of a run the stack watchdog stopped, after the retry did not save it.
 * A named code is the point: the step fails with "stack outage" (86) instead of
 * being cancelled on the job's 90-minute ceiling, where nothing says why.
 */
export const EXIT_STACK_OUTAGE = 86;

/** The hosting layer's HTML error page, not one of our JSON answers. */
export function pageTitle(text) {
  const match = /<title[^>]*>([^<]*)<\/title>/i.exec(text ?? '');
  return match === null ? null : match[1].trim();
}

export function looksLikeProxyPage(text) {
  return (text ?? '').trimStart().startsWith('<');
}

/** One line for the log: what the probe saw, in the operator's terms. */
export function describeProbe(result) {
  if (result.httpStatus === null) {
    const dns = result.dns?.addresses?.length ? `; DNS ${result.dns.addresses.map(({ address, family }) => `${family === 6 ? 'IPv6' : 'IPv4'}=${address}`).join(', ')}` : '';
    const dnsError = result.dns?.error ? `; DNS lookup ${result.dns.error}` : '';
    return `CI runner received no HTTP response after ${result.durationMs ?? 'unknown'} ms (${result.error ?? 'unknown'})${dns}${dnsError}`;
  }
  const proxy = result.proxyPage ? `, proxy page "${result.title ?? 'untitled'}"` : '';
  return `HTTP ${result.httpStatus}${proxy}`;
}

export function createState({ apiUrl, threshold, intervalMs, now = () => new Date().toISOString() }) {
  return {
    startedAt: now(),
    finishedAt: null,
    apiUrl,
    aborted: false,
    threshold,
    intervalMs,
    consecutiveFailures: 0,
    outage: null,
    probes: [],
  };
}

/**
 * Fold one probe into the state: keeps the last `MAX_PROBES_KEPT` probes, opens
 * or extends the outage window and counts consecutive failures. Returns `true`
 * exactly once per outage — the probe that reaches the threshold, i.e. the one
 * that aborts the run.
 */
export function registerProbe(state, result, threshold = state.threshold) {
  state.probes.push(result);
  if (state.probes.length > MAX_PROBES_KEPT) state.probes.shift();

  if (result.ok) {
    state.consecutiveFailures = 0;
    if (state.outage !== null && state.outage.recovered !== true) {
      state.outage.recovered = true;
      state.outage.recoveredAt = result.at;
    }
    return false;
  }

  state.consecutiveFailures += 1;
  if (state.outage === null || state.outage.recovered === true) {
    state.outage = { firstAt: result.at, lastAt: result.at, durationMs: 0, recovered: false };
  } else {
    state.outage.lastAt = result.at;
    state.outage.durationMs = Date.parse(result.at) - Date.parse(state.outage.firstAt);
    state.outage.recovered = false;
  }
  return state.consecutiveFailures === threshold;
}

function readNumber(name, fallback, minimum) {
  return readNumberFrom(process.env, name, fallback, minimum);
}

function readNumberFrom(env, name, fallback, minimum) {
  const raw = env[name];
  if (raw === undefined || raw.trim() === '') return fallback;
  const parsed = Number(raw);
  return Number.isFinite(parsed) && parsed >= minimum ? parsed : fallback;
}

/**
 * One automatic retry after an outage, and no more. A stack that answers again in
 * two minutes (what both 2026-12-06 incidents did) turns into a green run; a stack
 * that does not is red, with the annotation that says so. `0` disables the retry
 * (local work against a machine that is deliberately down).
 */
export function readRetryPolicy(env = process.env) {
  return {
    retries: readNumberFrom(env, 'E2E_STACK_OUTAGE_RETRIES', 1, 0),
    delayMs: readNumberFrom(env, 'E2E_STACK_OUTAGE_RETRY_DELAY_MS', 120_000, 1_000),
    ceilingMs: attemptCeilingMs(env),
  };
}

/** `true` while an attempt that was aborted still has a retry behind it. */
export function shouldRetryAfterAbort({ attempt, retries }) {
  if (!Number.isInteger(attempt) || attempt < 1) return false;
  if (!Number.isInteger(retries) || retries < 1) return false;
  return attempt <= retries;
}

/**
 * The whole retry decision, in one place and without timers, so the test can drive
 * it: run the attempt, stop on a real verdict, retry an outage, fail when the
 * retries are spent. `runAttempt(attempt)` returns `{ aborted, exitCode }`.
 */
export async function runSuiteAttempts({ runAttempt, retryPolicy, sleep, log = console.log }) {
  const outcomes = [];
  for (let attempt = 1; ; attempt += 1) {
    const outcome = await runAttempt(attempt);
    outcomes.push(outcome);
    if (!outcome.aborted) {
      return { aborted: false, exitCode: outcome.exitCode, attempts: outcomes };
    }
    // A ceiling stop is final on purpose: the attempt already spent its bound, and a
    // retry would spend a second one on top of it — past the job's own ceiling.
    if (outcome.ceiling === true) {
      log(
        `[e2e] attempt ${attempt} hit its ceiling (${Math.round((retryPolicy.ceilingMs ?? 0) / 1000)} s); no retry — the bound is final.`,
      );
      return {
        aborted: true,
        exitCode: outcome.exitCode === 0 ? 1 : outcome.exitCode,
        attempts: outcomes,
      };
    }
    if (!shouldRetryAfterAbort({ attempt, retries: retryPolicy.retries })) {
      return {
        aborted: true,
        exitCode: outcome.exitCode === 0 ? 1 : outcome.exitCode,
        attempts: outcomes,
      };
    }
    log(
      `[e2e] attempt ${attempt} was stopped by the stack watchdog; the stack is not the code. ` +
        `Retrying in ${Math.round(retryPolicy.delayMs / 1000)} s (attempt ${attempt + 1} of ${retryPolicy.retries + 1}) — ` +
        'the retry decides this job.',
    );
    await sleep(retryPolicy.delayMs);
  }
}

/**
 * How long the wrapper keeps waiting for a Playwright process it has already
 * killed. `0` disables the window (old behaviour: wait forever, which is what
 * hung run 48820204800).
 */
export function abortExitDeadlineMs(env = process.env) {
  const raw = env.E2E_STACK_ABORT_EXIT_MS;
  if (raw === undefined || raw.trim() === '') return 15_000;
  const parsed = Number(raw);
  if (!Number.isFinite(parsed) || parsed < 0) return 15_000;
  return Math.trunc(parsed);
}

/**
 * Upper bound on one watched attempt. The probe threshold catches a stack that is
 * *down*; it misses a stack that *flaps* (a few failures, then an answer, then
 * failures again), because every answer resets the streak. `0` disables the bound.
 */
export function attemptCeilingMs(env = process.env) {
  const raw = env.E2E_STACK_ATTEMPT_CEILING_MS;
  if (raw === undefined || raw.trim() === '') return 75 * 60_000;
  const parsed = Number(raw);
  if (!Number.isFinite(parsed) || parsed < 0) return 75 * 60_000;
  if (parsed === 0) return 0;
  return Math.max(1_000, Math.trunc(parsed));
}

const delay = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

/**
 * The code the job sees for one attempt. An attempt the wrapper stopped has no
 * verdict of its own: the child's code is then an artefact of our own SIGTERM, so
 * the job says `86` — stack outage / attempt ceiling — instead of a bare `1` that
 * reads like a failed test.
 */
export function attemptExitCode({ aborted, code }) {
  return aborted ? EXIT_STACK_OUTAGE : code;
}

/**
 * Settle one attempt: the child's exit, or — once the watchdog has aborted the
 * run — a bounded wait that ends in `EXIT_STACK_OUTAGE`.
 *
 * `aborted` resolves when the probe trips. SIGTERM is sent by the caller (so the
 * graceful path stays where it was); this function sends SIGKILL after
 * `killGraceMs` and stops waiting `exitAfterAbortMs` later. A child that exits
 * first is never reported as forced: the wrapper's verdict is the child's code.
 */
export async function settleAfterAbort({
  exit,
  aborted,
  killGraceMs,
  exitAfterAbortMs,
  kill,
  log = console.log,
}) {
  // `finished` keeps the abandoned branch quiet: once the child has exited, the
  // race is decided and the wrapper must not send a signal to a process that is
  // gone (`killTree` would ignore it, but a test — and a reader — should not have
  // to know that).
  let finished = false;
  const exited = exit.then((code) => {
    finished = true;
    return { forced: false, code };
  });
  const forced = aborted.then(async () => {
    await delay(killGraceMs);
    if (finished) return { forced: false, code: 0 };
    kill('SIGKILL');
    await delay(exitAfterAbortMs);
    if (finished) return { forced: false, code: 0 };
    log(
      `[e2e] Playwright did not exit within ${killGraceMs + exitAfterAbortMs} ms of the abort — ` +
        `leaving the step now with ${EXIT_STACK_OUTAGE} (stack outage, not a code regression).`,
    );
    return { forced: true, code: EXIT_STACK_OUTAGE };
  });
  return Promise.race([exited, forced]);
}

function playwrightCli() {
  const candidates = [
    path.join(projectRoot, 'node_modules', '@playwright', 'test', 'cli.js'),
    path.join(projectRoot, 'node_modules', 'playwright', 'cli.js'),
  ];
  return candidates.find((candidate) => existsSync(candidate)) ?? null;
}

async function dnsSnapshot(apiUrl, timeoutMs = 1_500) {
  const hostname = new URL(apiUrl).hostname;
  let timer;
  try {
    const addresses = await Promise.race([
      lookup(hostname, { all: true, verbatim: true }),
      new Promise((_, reject) => {
        timer = setTimeout(() => reject(new Error('lookup timeout')), timeoutMs);
      }),
    ]);
    return { hostname, addresses: addresses.map(({ address, family }) => ({ address, family })) };
  } catch (error) {
    return { hostname, addresses: [], error: String(error?.code ?? error?.message ?? error) };
  } finally {
    if (timer !== undefined) clearTimeout(timer);
  }
}

function networkErrorDetails(error) {
  const details = [];
  let current = error;
  for (let depth = 0; current != null && depth < 4; depth += 1) {
    details.push({
      name: current.name ?? null,
      code: current.code ?? null,
      message: String(current.message ?? current).slice(0, 300),
      address: current.address ?? null,
      port: current.port ?? null,
    });
    current = current.cause;
  }
  const nested = error?.cause?.errors;
  if (Array.isArray(nested)) {
    for (const item of nested.slice(0, 6)) {
      details.push({ name: item?.name ?? null, code: item?.code ?? null, address: item?.address ?? null, port: item?.port ?? null });
    }
  }
  return details;
}

async function probe(apiUrl, timeoutMs) {
  const at = new Date().toISOString();
  const startedAt = Date.now();
  try {
    const response = await fetch(`${apiUrl}/health`, { signal: AbortSignal.timeout(timeoutMs) });
    let body = '';
    try {
      body = await response.text();
    } catch {
      body = '';
    }
    let health = null;
    try {
      health = JSON.parse(body)?.status ?? null;
    } catch {
      health = null;
    }
    return {
      at,
      durationMs: Date.now() - startedAt,
      ok: response.ok && health === 'ok',
      httpStatus: response.status,
      proxyPage: looksLikeProxyPage(body),
      title: pageTitle(body),
      error: null,
      dns: null,
      networkError: null,
    };
  } catch (error) {
    const cause = error?.cause;
    return {
      at,
      durationMs: Date.now() - startedAt,
      ok: false,
      httpStatus: null,
      proxyPage: false,
      title: null,
      error: String(cause?.code ?? cause?.message ?? error?.message ?? error),
      dns: await dnsSnapshot(apiUrl),
      networkError: networkErrorDetails(error),
    };
  }
}

function writeReport(reportPath, state) {
  try {
    writeFileSync(reportPath, `${JSON.stringify(state, null, 2)}\n`, 'utf8');
  } catch (error) {
    console.log(`[e2e] could not write ${reportPath}: ${String(error)}`);
  }
}

function killTree(child, signal) {
  if (child.exitCode !== null || child.pid === undefined) return;
  if (process.platform === 'win32') {
    child.kill(signal);
    return;
  }
  try {
    // The child leads its own process group (`detached`), so the signal reaches
    // Playwright *and* its workers — a stopped run must not leave a Chromium behind.
    process.kill(-child.pid, signal);
  } catch {
    try {
      child.kill(signal);
    } catch {
      /* already gone */
    }
  }
}

function spawnPlaywright(args) {
  const cli = playwrightCli();
  if (cli === null) {
    console.log('[e2e] @playwright/test is not installed — run `npm ci` in e2e/.');
    return null;
  }
  return spawn(process.execPath, [cli, 'test', ...args], {
    cwd: projectRoot,
    stdio: 'inherit',
    env: process.env,
    detached: process.platform !== 'win32',
  });
}

function waitForExit(child) {
  return new Promise((resolve) => {
    child.on('exit', (code, signal) => resolve(code ?? (signal === null ? 1 : 1)));
  });
}

/**
 * One attempt: spawn Playwright and probe the stack behind it. Returns
 * `{ attempt, startedAt, finishedAt, aborted, exitCode }`; `aborted` means the
 * probe stopped this attempt, not that the run is over — `runSuiteAttempts`
 * decides whether a retry follows.
 */
async function runWatchedAttempt({
  state,
  attempt,
  args,
  apiUrl,
  probeIntervalMs,
  probeTimeoutMs,
  failuresToAbort,
  killGraceMs,
  exitAfterAbortMs,
  attemptCeilingMs,
  reportPath,
}) {
  const startedAt = new Date().toISOString();
  const child = spawnPlaywright(args);
  if (child === null) {
    return {
      attempt,
      startedAt,
      finishedAt: new Date().toISOString(),
      aborted: false,
      exitCode: 1,
    };
  }

  let aborted = false;
  let ceilingHit = false;
  let armed = true;
  // Resolved when the probe trips, so the settlement below knows when the bounded
  // wait starts. Before the abort this promise simply never resolves; the race is
  // then decided by the child's own exit.
  let signalAbort = () => {};
  const abortSignal = new Promise((resolve) => {
    signalAbort = resolve;
  });

  const note = async () => {
    if (!armed || child.exitCode !== null) return;
    const result = await probe(apiUrl, probeTimeoutMs);
    const recovered = result.ok && state.outage !== null && state.outage.recovered !== true;
    const trip = registerProbe(state, result, failuresToAbort);

    if (recovered) {
      console.log(`[e2e] GET ${apiUrl}/health answers again — the outage is over.`);
      return;
    }
    if (result.ok) return;

    if (state.consecutiveFailures === 1) {
      console.log(
        `::warning title=E2E stack probe failed::GET ${apiUrl}/health -> ${describeProbe(result)}. Watching: the run continues until ${failuresToAbort} consecutive failures.`,
      );
      return;
    }
    if (!trip) {
      console.log(
        `[e2e] probe failed again (${state.consecutiveFailures}/${failuresToAbort}): ${describeProbe(result)}.`,
      );
      return;
    }

    console.log(
      `::error title=E2E health probe failed from GitHub runner::GET ${apiUrl}/health failed ${state.consecutiveFailures} times since ${state.outage?.firstAt} (${describeProbe(result)}). This proves only that this runner did not receive a valid health response; it does not establish reachability from a user's network. Stopping Playwright to avoid misclassifying infrastructure failures as product failures. Check the deploy/restart history of the stack for ${state.outage?.firstAt}–${state.outage?.lastAt}, then re-run: Actions -> CI -> Run workflow (specs from the failure summary).`,
    );
    stop('stack-outage');
  };

  /**
   * One way to end an attempt, whichever probe or timer decides: name the reason
   * in the state (so the report says which bound fired), then hand over to the
   * bounded settlement below.
   */
  const stop = (reason) => {
    if (aborted) return;
    armed = false;
    aborted = true;
    ceilingHit = reason === 'attempt-ceiling';
    state.aborted = true;
    state.stopReason = reason;
    state.finishedAt = new Date().toISOString();
    writeReport(reportPath, state);
    killTree(child, 'SIGTERM');
    signalAbort();
  };

  const timer = setInterval(() => {
    void note();
  }, probeIntervalMs);
  timer.unref?.();

  // A stack that flaps never reaches the consecutive threshold, so the attempt
  // itself needs an end. Fires once; `stop` is idempotent.
  const ceiling =
    attemptCeilingMs > 0
      ? setTimeout(() => {
          if (!armed || child.exitCode !== null) return;
          console.log(
            `::error title=E2E attempt ceiling reached (infrastructure guard)::the attempt ran ${Math.round(attemptCeilingMs / 1000)} s without the suite finishing. The probe threshold did not trip, which is what a flapping stack looks like. Stopping the attempt; the bound is final (no retry, a second attempt would cross the job ceiling). Check the deploy/restart history of the stack, then re-run: Actions -> CI -> Run workflow.`,
          );
          stop('attempt-ceiling');
        }, attemptCeilingMs)
      : null;
  ceiling?.unref?.();

  const forward = (signal) => {
    armed = false;
    killTree(child, signal);
  };
  process.on('SIGINT', () => forward('SIGINT'));
  process.on('SIGTERM', () => forward('SIGTERM'));

  const settled = await settleAfterAbort({
    exit: waitForExit(child),
    aborted: abortSignal,
    killGraceMs,
    exitAfterAbortMs,
    kill: (signal) => killTree(child, signal),
  });
  const code = settled.code;
  armed = false;
  clearInterval(timer);
  if (ceiling !== null) clearTimeout(ceiling);

  // One last look, so the report says whether the stack came back before the job
  // ended — a transient restart and a stack that is still down need different
  // follow-ups from whoever reads the job.
  if (state.outage !== null) {
    registerProbe(state, await probe(apiUrl, probeTimeoutMs), failuresToAbort);
  }

  return {
    attempt,
    startedAt,
    finishedAt: new Date().toISOString(),
    aborted,
    ceiling: ceilingHit,
    exitCode: attemptExitCode({ aborted, code }),
  };
}

async function main() {
  const args = process.argv.slice(2);
  const probeIntervalMs = readNumber('E2E_STACK_PROBE_INTERVAL_MS', 15_000, 1_000);
  const probeTimeoutMs = readNumber('E2E_STACK_PROBE_TIMEOUT_MS', 10_000, 1_000);
  const failuresToAbort = readNumber('E2E_STACK_FAILURES_TO_ABORT', 4, 1);
  const killGraceMs = readNumber('E2E_STACK_KILL_GRACE_MS', 20_000, 1_000);
  const exitAfterAbortMs = abortExitDeadlineMs();
  const attemptCeiling = attemptCeilingMs();
  const watchdogEnabled = (process.env.E2E_STACK_WATCHDOG ?? 'on').trim().toLowerCase() !== 'off';
  const reportPath =
    process.env.E2E_STACK_WATCH_FILE?.trim() || path.join(projectRoot, 'stack-watch.json');
  const apiUrl = (process.env.E2E_API_URL ?? '').trim().replace(/\/+$/, '');

  if (!watchdogEnabled || apiUrl === '') {
    console.log(
      `[e2e] stack watchdog off (${watchdogEnabled ? 'E2E_API_URL is empty' : 'E2E_STACK_WATCHDOG=off'}) — running Playwright unchanged.`,
    );
    const plain = spawnPlaywright(args);
    return plain === null ? 1 : await waitForExit(plain);
  }

  const retryPolicy = readRetryPolicy();
  const state = createState({
    apiUrl,
    threshold: failuresToAbort,
    intervalMs: probeIntervalMs,
  });
  state.attempts = [];
  state.retries = retryPolicy.retries;

  const outcome = await runSuiteAttempts({
    retryPolicy,
    sleep: (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
    runAttempt: async (attempt) => {
      const result = await runWatchedAttempt({
        state,
        attempt,
        args,
        apiUrl,
        probeIntervalMs,
        probeTimeoutMs,
        failuresToAbort,
        killGraceMs,
        exitAfterAbortMs,
        attemptCeilingMs: attemptCeiling,
        reportPath,
      });
      state.attempts.push({ ...result });
      // The retry is a fresh run: its own streak starts at zero, but the outage
      // window and the attempts list stay in the report — an outage the retry
      // survived is a warning for the reader, not a silently dropped fact.
      state.consecutiveFailures = 0;
      state.aborted = result.aborted;
      return result;
    },
  });

  state.finishedAt = new Date().toISOString();
  state.aborted = outcome.aborted;
  writeReport(reportPath, state);

  if (outcome.aborted) {
    console.log(
      `[e2e] stopped by the ${state.stopReason === 'attempt-ceiling' ? 'attempt ceiling' : 'stack watchdog'} (reason: ${state.stopReason ?? 'stack-outage'}) on attempt ${outcome.attempts.length}/${retryPolicy.retries + 1}; the timeline is in ${path.basename(reportPath)}.`,
    );
    console.log(
      `[e2e] exit ${outcome.exitCode === EXIT_STACK_OUTAGE ? EXIT_STACK_OUTAGE : outcome.exitCode}: the stack was gone, the suite did not describe the product. This is an infrastructure failure — re-run the workflow when the stack answers /health again.`,
    );
  } else if (outcome.attempts.length > 1) {
    console.log(
      `[e2e] attempt ${outcome.attempts.length} answered; the outage that stopped the earlier attempt is recorded in ${path.basename(reportPath)} as a warning.`,
    );
  }
  return outcome.exitCode;
}

const invokedDirectly =
  process.argv[1] !== undefined && path.resolve(process.argv[1]) === path.resolve(fileURLToPath(import.meta.url));

if (invokedDirectly) {
  main().then(
    (code) => process.exit(code),
    (error) => {
      console.error(
        `[e2e] run-e2e wrapper failed: ${error instanceof Error ? (error.stack ?? error.message) : String(error)}`,
      );
      process.exit(1);
    },
  );
}
