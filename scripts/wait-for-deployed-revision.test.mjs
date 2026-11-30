import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  commitMatches,
  evaluateDeployProbe,
  revisionWaitDefaults,
  shortSha,
  waitForDeployedRevision,
} from './wait-for-deployed-revision.mjs';

const mergeCommit = 'abc1234def567890abc1234def567890abc12345';
const pushedAt = '2026-12-01T10:00:00.000Z';
const expected = { commit: mergeCommit, pushedAt };

function healthy(body) {
  return { status: 200, body: { status: 'ok', ...body } };
}

/** A fake clock: `sleep` advances it, so a 7-minute wait is instant. */
function fakeTime(startMs = Date.parse(pushedAt) + 60_000) {
  let current = startMs;
  return {
    now: () => current,
    sleep: async (ms) => {
      current += ms;
    },
  };
}

function scriptedProbe(sequence) {
  let index = 0;
  return async () => sequence[Math.min(index++, sequence.length - 1)];
}

test('a matching commit is proof, full SHA or short form, either side', () => {
  assert.equal(commitMatches(mergeCommit, mergeCommit), true);
  assert.equal(commitMatches('abc1234', mergeCommit), true);
  assert.equal(commitMatches(mergeCommit, 'abc1234'), true);
  assert.equal(commitMatches('ABC1234', mergeCommit), true);
  assert.equal(commitMatches('abc1235', mergeCommit), false);
  assert.equal(commitMatches('', mergeCommit), false);
  assert.equal(commitMatches(undefined, mergeCommit), false);
  // Shorter than seven characters must match exactly: "ab" would accept anything.
  assert.equal(commitMatches('ab', 'abc1234'), false);
});

test('shortSha never invents a value', () => {
  assert.equal(shortSha(mergeCommit), 'abc1234');
  assert.equal(shortSha('abc'), 'abc');
  assert.equal(shortSha(undefined), 'unknown');
});

test('the old container answering 200 is not a deploy', () => {
  const decision = evaluateDeployProbe(healthy({ commit: 'fff0000' }), expected);
  assert.equal(decision.state, 'waiting');
  assert.match(decision.reason, /fff0000/);
  assert.match(decision.reason, /abc1234/);
});

test('a process started after the merge proves the rebuild when no commit is reported', () => {
  const decision = evaluateDeployProbe(healthy({ startedAt: '2026-12-01T10:02:00.000Z' }), expected);
  assert.equal(decision.state, 'deployed');
});

test('a process older than the merge is the previous container', () => {
  const decision = evaluateDeployProbe(healthy({ startedAt: '2026-12-01T09:00:00.000Z' }), expected);
  assert.equal(decision.state, 'waiting');
  assert.match(decision.reason, /before the merge/);
});

test('a clock a minute behind the runner is tolerated, not treated as stale', () => {
  const decision = evaluateDeployProbe(healthy({ startedAt: '2026-12-01T09:59:30.000Z' }), expected);
  assert.equal(decision.state, 'deployed');
});

test('a host that reports nothing is unverifiable, never "deployed"', () => {
  assert.equal(evaluateDeployProbe(healthy({}), expected).state, 'unverifiable');
  assert.equal(evaluateDeployProbe(healthy({ startedAt: 'not a date' }), expected).state, 'unverifiable');
});

test('an unhealthy or non-JSON answer keeps waiting', () => {
  assert.equal(evaluateDeployProbe({ status: 502, body: null }, expected).state, 'waiting');
  assert.equal(evaluateDeployProbe({ status: 200, body: null }, expected).state, 'waiting');
  assert.equal(evaluateDeployProbe({ status: 200, body: { status: 'degraded' } }, expected).state, 'waiting');
  assert.equal(evaluateDeployProbe({ status: 0, body: null }, expected).state, 'waiting');
});

test('the wait returns as soon as the merged commit answers (no fixed sleep)', async () => {
  const clock = fakeTime();
  const outcome = await waitForDeployedRevision({
    probe: scriptedProbe([healthy({ commit: mergeCommit })]),
    expected,
    ...clock,
  });
  assert.equal(outcome.ok, true);
  assert.equal(outcome.verified, true);
  assert.equal(outcome.attempts, 1);
});

test('a container that lags a few probes is waited out, not failed', async () => {
  const clock = fakeTime();
  const outcome = await waitForDeployedRevision({
    probe: scriptedProbe([
      healthy({ commit: 'fff0000' }),
      { status: 502, body: null },
      healthy({ commit: 'fff0000' }),
      healthy({ commit: mergeCommit }),
    ]),
    expected,
    ...clock,
    log: () => {},
  });
  assert.equal(outcome.ok, true);
  assert.equal(outcome.verified, true);
  assert.equal(outcome.attempts, 4);
  // 10-second interval between the four probes.
  assert.ok(outcome.elapsedMs >= 30_000);
});

test('the deadline is a failure, because the merged code never went live', async () => {
  const clock = fakeTime();
  const outcome = await waitForDeployedRevision({
    probe: scriptedProbe([healthy({ commit: 'fff0000' })]),
    expected,
    waitMs: 60_000,
    ...clock,
    log: () => {},
  });
  assert.equal(outcome.ok, false);
  assert.equal(outcome.verified, false);
  assert.match(outcome.reason, /fff0000/);
  // 60 s wait, one probe every 10 s: the loop stops at the deadline, not after it.
  assert.ok(outcome.elapsedMs <= 70_000);
});

test('a host without build metadata proceeds only after the settle window', async () => {
  const clock = fakeTime();
  const outcome = await waitForDeployedRevision({
    probe: scriptedProbe([healthy({})]),
    expected,
    ...clock,
    log: () => {},
  });
  assert.equal(outcome.ok, true);
  assert.equal(outcome.verified, false);
  assert.match(outcome.reason, /neither a commit nor a start time/);
  assert.ok(outcome.elapsedMs >= revisionWaitDefaults.settleMs);
});

test('an unverifiable stack that flaps never settles', async () => {
  const clock = fakeTime();
  let index = 0;
  const outcome = await waitForDeployedRevision({
    probe: async () => {
      index += 1;
      return index % 2 === 0 ? healthy({}) : { status: 503, body: null };
    },
    expected,
    waitMs: 120_000,
    ...clock,
    log: () => {},
  });
  assert.equal(outcome.ok, false);
});
