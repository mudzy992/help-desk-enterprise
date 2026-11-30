/*
  Wait until the merged commit is the one that answers `/health`.

  The post-merge browser gate (`docs/plans/CI-KVALITETNA-KAPIJA.md` §16) runs on a
  push to `master`, and a push to `master` starts a Coolify rebuild of the very
  stack the browser would measure. Starting Playwright at that moment produces a
  result about the container that is being replaced — the same trap that made
  "never run e2e on master" the rule before this. Waiting for port 200 is not
  enough either: the old container answers 200 perfectly well.

  So the gate asks the running build, in this order:

  1. `commit` — the probe's `SOURCE_COMMIT`/`APP_VERSION`. A match on the first
     seven characters is the proof; a *different* commit means "not deployed yet",
     and the wait continues.
  2. `startedAt` — when the process started. Without a reported commit, a process
     that started after the merge proves the container was rebuilt for it.
  3. neither — the host reports no build metadata at all. Then nothing can prove
     the revision, and the gate proceeds only after `settleMs` of healthy answers,
     with an annotation that says so. It never silently claims a verification it
     did not make.

  A timeout is reported as a failure, not as a warning: if six minutes pass and the
  merged commit is still not live, the deploy failed or Coolify built something
  else, and running the browser would hide that behind green specs.
*/

import path from 'node:path';
import { fileURLToPath } from 'node:url';

export const revisionWaitDefaults = Object.freeze({
  /** How often the probe is asked. */
  intervalMs: 10_000,
  /** Healthy-but-unverifiable answers needed before proceeding anyway. */
  settleMs: 60_000,
  /** Tolerated clock skew between the runner and the container. */
  skewMs: 60_000,
  /** Never wait longer than this by default (the user's 30 s–6 min observation). */
  waitMs: 420_000,
});

/** First seven characters — the git default short SHA, and all a log line needs. */
export function shortSha(value) {
  if (typeof value !== 'string') return 'unknown';
  const trimmed = value.trim();
  return trimmed.length <= 7 ? trimmed : `${trimmed.slice(0, 7)}`;
}

/**
 * Does the running commit name the expected one? Accepts the full SHA, the
 * seven-character short form on either side, and is case-insensitive. Anything
 * shorter than seven characters must match exactly — a two-character "match"
 * would accept almost any other build.
 */
export function commitMatches(actual, expected) {
  if (typeof actual !== 'string' || typeof expected !== 'string') return false;
  const left = actual.trim().toLowerCase();
  const right = expected.trim().toLowerCase();
  if (left === '' || right === '') return false;
  if (left.length < 7 || right.length < 7) return left === right;
  return left.slice(0, 7) === right.slice(0, 7);
}

/**
 * What one probe says. `probe` is `{ status, body }` where `body` is the parsed
 * `/health` payload; `expected` is `{ commit, pushedAt }`.
 *
 * Returns `deployed` (proof), `waiting` (keep asking) or `unverifiable` (the host
 * reports neither commit nor start time).
 */
export function evaluateDeployProbe(probe, expected, options = {}) {
  const skewMs = options.skewMs ?? revisionWaitDefaults.skewMs;
  const status = typeof probe?.status === 'number' ? probe.status : 0;
  if (status !== 200) return { state: 'waiting', reason: `health answered ${status || 'nothing'}` };
  const body = probe?.body ?? {};
  if (body.status !== 'ok') return { state: 'waiting', reason: 'health body is not { status: "ok" }' };

  if (typeof body.commit === 'string' && body.commit.trim() !== '') {
    return commitMatches(body.commit, expected?.commit)
      ? { state: 'deployed', reason: `the running commit is ${shortSha(body.commit)}` }
      : {
          state: 'waiting',
          reason: `the stack reports ${shortSha(body.commit)}, the merge is ${shortSha(expected?.commit)}`,
        };
  }

  const startedAt = Date.parse(typeof body.startedAt === 'string' ? body.startedAt : '');
  const pushedAt = Date.parse(typeof expected?.pushedAt === 'string' ? expected.pushedAt : '');
  if (Number.isNaN(startedAt) || Number.isNaN(pushedAt)) {
    return {
      state: 'unverifiable',
      reason: 'health reports neither a commit nor a start time',
    };
  }
  if (startedAt >= pushedAt - skewMs) {
    return {
      state: 'deployed',
      reason: `the process started at ${body.startedAt}, after the merge (no commit reported)`,
    };
  }
  return {
    state: 'waiting',
    reason: `the process started at ${body.startedAt}, before the merge`,
  };
}

/**
 * Poll until the merged revision answers, the deadline passes, or the host proves
 * to be unverifiable and stays healthy for `settleMs`.
 *
 * `probe`, `sleep` and `now` are injected so the loop is tested without a network
 * or a real clock.
 */
export async function waitForDeployedRevision({
  probe,
  expected,
  now = () => Date.now(),
  sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
  waitMs = revisionWaitDefaults.waitMs,
  intervalMs = revisionWaitDefaults.intervalMs,
  settleMs = revisionWaitDefaults.settleMs,
  skewMs = revisionWaitDefaults.skewMs,
  log = () => {},
}) {
  const startedAt = now();
  const deadline = startedAt + waitMs;
  let healthySince = null;
  let attempts = 0;
  let lastReason = 'no probe has run yet';

  for (;;) {
    attempts += 1;
    const result = await probe();
    const decision = evaluateDeployProbe(result, expected, { skewMs });
    lastReason = decision.reason;
    log(`probe ${attempts}: ${decision.state} — ${decision.reason}`);

    if (decision.state === 'deployed') {
      return { ok: true, verified: true, attempts, reason: decision.reason, elapsedMs: now() - startedAt };
    }
    if (decision.state === 'unverifiable') {
      if (healthySince === null) {
        healthySince = now();
      } else if (now() - healthySince >= settleMs) {
        return {
          ok: true,
          verified: false,
          attempts,
          reason: `${decision.reason}; proceeding after ${Math.round(settleMs / 1000)} s of healthy answers`,
          elapsedMs: now() - startedAt,
        };
      }
    } else {
      healthySince = null;
    }

    if (now() >= deadline) {
      return { ok: false, verified: false, attempts, reason: lastReason, elapsedMs: now() - startedAt };
    }
    await sleep(intervalMs);
  }
}

function readLimit(env, name, fallbackMs) {
  const raw = env[name];
  if (raw === undefined || raw.trim() === '') return fallbackMs;
  const seconds = Number(raw);
  if (!Number.isFinite(seconds) || seconds <= 0) return fallbackMs;
  return Math.round(seconds * 1000);
}

async function probeHealth(baseUrl) {
  try {
    const response = await fetch(`${baseUrl.replace(/\/+$/, '')}/health`, {
      headers: { accept: 'application/json' },
      signal: AbortSignal.timeout(15_000),
    });
    let body = null;
    try {
      body = await response.json();
    } catch {
      body = null;
    }
    return { status: response.status, body };
  } catch {
    return { status: 0, body: null };
  }
}

function fail(title, message) {
  const escaped = message.replace(/%/g, '%25').replace(/\r/g, '%0D').replace(/\n/g, '%0A');
  console.error(`::error title=${title}::${escaped}`);
  return 1;
}

export async function main(env = process.env, fetchProbe = probeHealth) {
  const apiUrl = (env.E2E_API_URL ?? '').trim();
  if (apiUrl === '') {
    return fail(
      'Deploy wait has no target',
      'E2E_API_URL is empty, so there is nothing to poll. Set it as a repository variable (Settings -> Secrets and variables -> Actions -> Variables).',
    );
  }
  const expected = {
    commit: (env.EXPECTED_COMMIT ?? '').trim(),
    pushedAt: (env.PUSHED_AT ?? '').trim(),
  };
  if (expected.commit === '') {
    return fail(
      'Deploy wait has no expected commit',
      'EXPECTED_COMMIT is empty; the gate cannot tell the merged revision from the previous one.',
    );
  }

  const waitMs = readLimit(env, 'WAIT_SECONDS', revisionWaitDefaults.waitMs);
  const settleMs = readLimit(env, 'SETTLE_SECONDS', revisionWaitDefaults.settleMs);

  console.log(
    `Waiting up to ${Math.round(waitMs / 1000)} s for ${shortSha(expected.commit)} to answer ${apiUrl}/health.`,
  );
  const outcome = await waitForDeployedRevision({
    probe: () => fetchProbe(apiUrl),
    expected,
    waitMs,
    settleMs,
    log: (line) => console.log(line),
  });

  const summary = `${outcome.reason} (${outcome.attempts} probe(s), ${Math.round(outcome.elapsedMs / 1000)} s)`;
  if (!outcome.ok) {
    return fail(
      'Merged revision is not live',
      `${summary}. The stack never reported the merged commit; the deploy failed, is still running, or Coolify built another revision. The browser gate did not run.`,
    );
  }
  if (outcome.verified) {
    console.log(`::notice title=Deploy verified::${summary}`);
  } else {
    console.log(
      `::warning title=Deploy revision unverified::${summary}. Set SOURCE_COMMIT in the container (Coolify does it automatically for a normal deploy) so the gate can compare commits instead of relying on a start time.`,
    );
  }
  return 0;
}

if (process.argv[1] !== undefined && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main().then((code) => {
    process.exitCode = code;
  });
}
