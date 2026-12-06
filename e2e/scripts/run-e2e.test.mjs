import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  createState,
  describeProbe,
  looksLikeProxyPage,
  pageTitle,
  readRetryPolicy,
  registerProbe,
  runSuiteAttempts,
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
    'network error (ENOTFOUND)',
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

  registerProbe(state, proxyOutage(45));
  assert.equal(state.outage.recovered, false);
  assert.equal(state.outage.firstAt, at(0), 'the window of the first outage is kept, not restarted');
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
  assert.deepEqual(readRetryPolicy({}), { retries: 1, delayMs: 120_000 });
  assert.deepEqual(readRetryPolicy({ E2E_STACK_OUTAGE_RETRIES: '0' }), {
    retries: 0,
    delayMs: 120_000,
  });
  assert.deepEqual(
    readRetryPolicy({ E2E_STACK_OUTAGE_RETRIES: '2', E2E_STACK_OUTAGE_RETRY_DELAY_MS: '5000' }),
    { retries: 2, delayMs: 5_000 },
  );
  // Garbage and too-small values fall back instead of disabling the watchdog's retry.
  assert.deepEqual(
    readRetryPolicy({ E2E_STACK_OUTAGE_RETRIES: 'nope', E2E_STACK_OUTAGE_RETRY_DELAY_MS: '10' }),
    { retries: 1, delayMs: 120_000 },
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
