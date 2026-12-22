import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  EXIT_STACK_OUTAGE,
  abortExitDeadlineMs,
  attemptCeilingMs,
  attemptExitCode,
  createState,
  describeProbe,
  looksLikeProxyPage,
  pageTitle,
  readRetryPolicy,
  registerProbe,
  runSuiteAttempts,
  settleAfterAbort,
  shouldRetryAfterAbort,
} from './run-e2e.mjs';

const at = (second) => new Date(Date.UTC(2026, 10, 17, 8, 50, second)).toISOString();
const healthy = (second) => ({ at: at(second), ok: true, httpStatus: 200, proxyPage: false, title: null, error: null });
const proxyOutage = (second) => ({
  at: at(second),
  ok: false,
  httpStatus: 503,
  proxyPage: true,
  title: 'Site not available',
  error: null,
});

test('pageTitle reads the hosting layer error page', () => {
  assert.equal(pageTitle('<html><head><title>Site not available</title></head></html>'), 'Site not available');
  assert.equal(pageTitle('{"status":"ok"}'), null);
  assert.equal(pageTitle(undefined), null);
});

test('looksLikeProxyPage separates an HTML page from our JSON API', () => {
  assert.equal(looksLikeProxyPage('  \n<!DOCTYPE html><html></html>'), true);
  assert.equal(looksLikeProxyPage('{"status":"ok"}'), false);
  assert.equal(looksLikeProxyPage(''), false);
});

test('describeProbe names the proxy page instead of a bare status code', () => {
  assert.equal(describeProbe(proxyOutage(0)), 'HTTP 503, proxy page "Site not available"');
  assert.equal(
    describeProbe({ at: at(0), ok: false, httpStatus: null, proxyPage: false, title: null, error: 'ENOTFOUND' }),
    'CI runner received no HTTP response after unknown ms (ENOTFOUND)',
  );
});

test('registerProbe opens the outage window on the first failure and keeps counting', () => {
  const state = createState({ apiUrl: 'https://api.example', threshold: 3, intervalMs: 15_000, now: () => at(0) });
  assert.equal(registerProbe(state, healthy(0)), false);
  assert.equal(state.outage, null);
  assert.equal(registerProbe(state, proxyOutage(15)), false);
  assert.equal(registerProbe(state, proxyOutage(30)), false);
  assert.equal(state.consecutiveFailures, 2);
  assert.equal(state.outage.firstAt, at(15));
  assert.equal(state.outage.lastAt, at(30));
  assert.equal(state.outage.durationMs, 15_000);
  assert.equal(state.outage.recovered, false);
});

test('registerProbe trips exactly once, on the probe that reaches the threshold', () => {
  const state = createState({ apiUrl: 'https://api.example', threshold: 3, intervalMs: 15_000, now: () => at(0) });
  const trips = [0, 15, 30, 45].map((second) => registerProbe(state, proxyOutage(second)));
  assert.deepEqual(trips, [false, false, true, false]);
  assert.equal(state.consecutiveFailures, 4);
});

test('registerProbe marks recovery and a second outage separately', () => {
  const state = createState({ apiUrl: 'https://api.example', threshold: 4, intervalMs: 15_000, now: () => at(0) });
  registerProbe(state, proxyOutage(0));
  registerProbe(state, proxyOutage(15));
  registerProbe(state, healthy(30));
  assert.equal(state.consecutiveFailures, 0);
  assert.equal(state.outage.recovered, true);
  assert.equal(state.outage.recoveredAt, at(30));

  // A recovered episode must not be stretched across later healthy time and a new flap.
  registerProbe(state, healthy(40));
  registerProbe(state, proxyOutage(45));
  assert.equal(state.outage.recovered, false);
  assert.equal(state.outage.firstAt, at(45));
});

test('registerProbe keeps the probe list bounded', () => {
  const state = createState({ apiUrl: 'https://api.example', threshold: 4, intervalMs: 15_000, now: () => at(0) });
  for (let second = 0; second < 90; second += 1) registerProbe(state, healthy(second));
  assert.equal(state.probes.length, 60);
  assert.equal(state.probes.at(-1).at, at(89));
});

/*
  Daily CI 47628140588 and PR run 47656632202 (2026-12-06): both were stopped by the
  watchdog during the same kind of outage, and both stacks answered again minutes
  later. The recovery the annotation asks a human for ("re-run: Actions -> CI -> Run
  workflow") is now performed once, automatically — without ever turning a still-broken
  stack into a green run.
*/

test('readRetryPolicy defaults to one retry after two minutes', () => {
  const ceiling = 75 * 60_000;
  assert.deepEqual(readRetryPolicy({}), { retries: 1, delayMs: 120_000, ceilingMs: ceiling });
  assert.deepEqual(readRetryPolicy({ E2E_STACK_OUTAGE_RETRIES: '0' }), {
    retries: 0,
    delayMs: 120_000,
    ceilingMs: ceiling,
  });
  assert.deepEqual(
    readRetryPolicy({ E2E_STACK_OUTAGE_RETRIES: '2', E2E_STACK_OUTAGE_RETRY_DELAY_MS: '5000' }),
    { retries: 2, delayMs: 5_000, ceilingMs: ceiling },
  );
  // Garbage and too-small values fall back instead of disabling the watchdog's retry.
  assert.deepEqual(
    readRetryPolicy({ E2E_STACK_OUTAGE_RETRIES: 'nope', E2E_STACK_OUTAGE_RETRY_DELAY_MS: '10' }),
    { retries: 1, delayMs: 120_000, ceilingMs: ceiling },
  );
});

test('shouldRetryAfterAbort allows exactly the configured number of retries', () => {
  assert.equal(shouldRetryAfterAbort({ attempt: 1, retries: 1 }), true);
  assert.equal(shouldRetryAfterAbort({ attempt: 2, retries: 1 }), false);
  assert.equal(shouldRetryAfterAbort({ attempt: 2, retries: 2 }), true);
  assert.equal(shouldRetryAfterAbort({ attempt: 3, retries: 2 }), false);
  assert.equal(shouldRetryAfterAbort({ attempt: 1, retries: 0 }), false);
  assert.equal(shouldRetryAfterAbort({ attempt: 0, retries: 1 }), false);
});

test('runSuiteAttempts retries an aborted attempt and lets the retry decide the job', async () => {
  const slept = [];
  const logged = [];
  const outcome = await runSuiteAttempts({
    retryPolicy: { retries: 1, delayMs: 2_000 },
    sleep: async (ms) => slept.push(ms),
    log: (line) => logged.push(line),
    runAttempt: async (attempt) =>
      attempt === 1 ? { attempt, aborted: true, exitCode: 1 } : { attempt, aborted: false, exitCode: 0 },
  });
  assert.equal(outcome.aborted, false);
  assert.equal(outcome.exitCode, 0);
  assert.deepEqual(
    outcome.attempts.map((attempt) => attempt.attempt),
    [1, 2],
  );
  assert.deepEqual(slept, [2_000]);
  assert.match(logged[0], /Retrying in 2 s \(attempt 2 of 2\)/);
});

test('runSuiteAttempts stops after a real failure instead of spending a retry', async () => {
  let calls = 0;
  const outcome = await runSuiteAttempts({
    retryPolicy: { retries: 1, delayMs: 1_000 },
    sleep: async () => assert.fail('a failing suite must not be retried'),
    runAttempt: async (attempt) => {
      calls += 1;
      return { attempt, aborted: false, exitCode: 2 };
    },
  });
  assert.equal(calls, 1);
  assert.equal(outcome.aborted, false);
  assert.equal(outcome.exitCode, 2);
});

test('runSuiteAttempts stays red when the retry is aborted too', async () => {
  const outcome = await runSuiteAttempts({
    retryPolicy: { retries: 1, delayMs: 1_000 },
    sleep: async () => undefined,
    log: () => undefined,
    runAttempt: async (attempt) => ({ attempt, aborted: true, exitCode: 1 }),
  });
  assert.equal(outcome.aborted, true);
  assert.equal(outcome.exitCode, 1);
  assert.equal(outcome.attempts.length, 2);
});

test('runSuiteAttempts with retries disabled fails the first aborted attempt', async () => {
  const outcome = await runSuiteAttempts({
    retryPolicy: { retries: 0, delayMs: 1_000 },
    sleep: async () => assert.fail('retries are disabled'),
    runAttempt: async (attempt) => ({ attempt, aborted: true, exitCode: 0 }),
  });
  assert.equal(outcome.aborted, true);
  // An aborted attempt always exits non-zero, even if the child exited 0 on SIGTERM.
  assert.equal(outcome.exitCode, 1);
});

/*
  Daily CI 48820204800 (2026-12-11): the watchdog stopped Playwright at ~17:04 and
  the step never returned — the job sat on the 90-minute ceiling and was `cancelled`
  at 17:39, so the run said "stopped" instead of "the stack was gone". The wrapper
  now ends the wait for a killed child and leaves with a named code.
*/

test('the stack-outage exit code is a named number, not a bare 1', () => {
  assert.equal(EXIT_STACK_OUTAGE, 86);
});

test('abortExitDeadlineMs defaults to 15 s, accepts 0 to disable, ignores junk', () => {
  assert.equal(abortExitDeadlineMs({}), 15_000);
  assert.equal(abortExitDeadlineMs({ E2E_STACK_ABORT_EXIT_MS: '  ' }), 15_000);
  assert.equal(abortExitDeadlineMs({ E2E_STACK_ABORT_EXIT_MS: '2500' }), 2500);
  assert.equal(abortExitDeadlineMs({ E2E_STACK_ABORT_EXIT_MS: '0' }), 0);
  assert.equal(abortExitDeadlineMs({ E2E_STACK_ABORT_EXIT_MS: '-5' }), 15_000);
  assert.equal(abortExitDeadlineMs({ E2E_STACK_ABORT_EXIT_MS: 'soon' }), 15_000);
});

test('settleAfterAbort reports the child code when it exits first, and kills nothing', async () => {
  const signals = [];
  let exited;
  const exit = new Promise((resolve) => {
    exited = resolve;
  });
  const aborted = new Promise((resolve) => {
    setTimeout(() => resolve(), 5);
  });

  const settlement = settleAfterAbort({
    exit,
    aborted,
    killGraceMs: 20,
    exitAfterAbortMs: 20,
    kill: (signal) => signals.push(signal),
    log: () => {},
  });
  exited(3);

  assert.deepEqual(await settlement, { forced: false, code: 3 });
  await new Promise((resolve) => setTimeout(resolve, 60));
  assert.deepEqual(signals, []);
});

test('settleAfterAbort stops waiting for a killed child and leaves with 86', async () => {
  const signals = [];
  const lines = [];
  const settlement = settleAfterAbort({
    exit: new Promise(() => {}),
    aborted: Promise.resolve(),
    killGraceMs: 5,
    exitAfterAbortMs: 5,
    kill: (signal) => signals.push(signal),
    log: (line) => lines.push(line),
  });

  assert.deepEqual(await settlement, { forced: true, code: EXIT_STACK_OUTAGE });
  assert.deepEqual(signals, ['SIGKILL']);
  assert.equal(lines.length, 1);
  assert.match(lines[0], /did not exit within 10 ms of the abort/);
  assert.match(lines[0], /86/);
});

test('settleAfterAbort with the window disabled still ends the wait', async () => {
  // `E2E_STACK_ABORT_EXIT_MS=0` is the tightest setting an operator can ask for;
  // it must not fall back to "wait forever".
  const settlement = settleAfterAbort({
    exit: new Promise(() => {}),
    aborted: Promise.resolve(),
    killGraceMs: 5,
    exitAfterAbortMs: 0,
    kill: () => {},
    log: () => {},
  });

  assert.deepEqual(await settlement, { forced: true, code: EXIT_STACK_OUTAGE });
});

test('runSuiteAttempts keeps the outage code instead of turning it into 1', async () => {
  const outcome = await runSuiteAttempts({
    retryPolicy: { retries: 0, delayMs: 1 },
    sleep: async () => {},
    log: () => {},
    runAttempt: async () => ({ attempt: 1, aborted: true, exitCode: EXIT_STACK_OUTAGE }),
  });

  assert.equal(outcome.aborted, true);
  assert.equal(outcome.exitCode, EXIT_STACK_OUTAGE);
});

test('attemptCeilingMs defaults to 75 min, clamps small values, 0 disables it', () => {
  assert.equal(attemptCeilingMs({}), 75 * 60_000);
  assert.equal(attemptCeilingMs({ E2E_STACK_ATTEMPT_CEILING_MS: '120000' }), 120_000);
  assert.equal(attemptCeilingMs({ E2E_STACK_ATTEMPT_CEILING_MS: '0' }), 0);
  assert.equal(attemptCeilingMs({ E2E_STACK_ATTEMPT_CEILING_MS: '5' }), 1_000);
  assert.equal(attemptCeilingMs({ E2E_STACK_ATTEMPT_CEILING_MS: '-1' }), 75 * 60_000);
  assert.equal(attemptCeilingMs({ E2E_STACK_ATTEMPT_CEILING_MS: 'later' }), 75 * 60_000);
});

test('runSuiteAttempts does not retry an attempt that hit its own ceiling', async () => {
  // Run 48820204800: the stack flapped for 50 minutes, the streak kept resetting,
  // and the job ended on the 90-minute ceiling. A second bounded attempt would do
  // the same thing twice, so a ceiling stop is final.
  let attempts = 0;
  const outcome = await runSuiteAttempts({
    retryPolicy: { retries: 1, delayMs: 1, ceilingMs: 4_500_000 },
    sleep: async () => {
      throw new Error('the ceiling stop must not sleep for a retry');
    },
    log: () => {},
    runAttempt: async (attempt) => {
      attempts += 1;
      return { attempt, aborted: true, ceiling: true, exitCode: EXIT_STACK_OUTAGE };
    },
  });

  assert.equal(attempts, 1);
  assert.equal(outcome.aborted, true);
  assert.equal(outcome.exitCode, EXIT_STACK_OUTAGE);
  assert.equal(outcome.attempts.length, 1);
});

test('attemptExitCode names a stopped attempt instead of repeating our own SIGTERM', () => {
  assert.equal(attemptExitCode({ aborted: true, code: 1 }), EXIT_STACK_OUTAGE);
  assert.equal(attemptExitCode({ aborted: true, code: 0 }), EXIT_STACK_OUTAGE);
  // A run that finished on its own keeps its verdict, green or red.
  assert.equal(attemptExitCode({ aborted: false, code: 0 }), 0);
  assert.equal(attemptExitCode({ aborted: false, code: 1 }), 1);
});
