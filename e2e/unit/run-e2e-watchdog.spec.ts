import { spawn } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { expect, test } from '@playwright/test';

/*
  Daily CI 48820204800 (2026-12-11): `/health` was down for 50 minutes, the probe
  threshold tripped at 17:03:56 (runner health-probe failure, `results.json` never written), and the job was still running at
  17:39:58 when the 90-minute ceiling cancelled it. A cancelled step reads as
  "somebody stopped it"; it does not name the stack.

  These tests run the wrapper as a black box against a stack that is not there
  (`127.0.0.1:9` refuses immediately) and a spec that would run for two minutes. The
  subject is the *end* of the run: the wrapper must leave with a named code in
  seconds, not sit on the job ceiling, and `stack-watch.json` must say which bound
  fired.

  `../scripts/run-e2e.mjs` is a Node script (`node --test` in
  `scripts/run-e2e.test.mjs` covers its pure parts: the settlement, the exit codes,
  the retry decision). Here it is started the way CI starts it, because that is the
  part that broke.
*/

const wrapper = join(__dirname, '..', 'scripts', 'run-e2e.mjs');
const fixtureConfig = join(__dirname, 'fixtures', 'watchdog', 'playwright.config.ts');

type Outcome = {
  readonly code: number | null;
  readonly elapsedMs: number;
  readonly output: string;
  readonly report: Record<string, unknown> | null;
};

async function runWrapper(overrides: Record<string, string>, timeoutMs = 90_000): Promise<Outcome> {
  const directory = mkdtempSync(join(tmpdir(), 'e2e-watchdog-'));
  const reportPath = join(directory, 'stack-watch.json');
  const startedAt = Date.now();

  const child = spawn(process.execPath, [wrapper, '-c', fixtureConfig], {
    env: {
      ...process.env,
      E2E_API_URL: 'http://127.0.0.1:9',
      E2E_STACK_PROBE_INTERVAL_MS: '1000',
      E2E_STACK_PROBE_TIMEOUT_MS: '1000',
      E2E_STACK_OUTAGE_RETRIES: '0',
      E2E_STACK_KILL_GRACE_MS: '1000',
      E2E_STACK_ABORT_EXIT_MS: '1000',
      E2E_STACK_WATCH_FILE: reportPath,
      ...overrides,
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  });

  let output = '';
  child.stdout.on('data', (chunk) => {
    output += String(chunk);
  });
  child.stderr.on('data', (chunk) => {
    output += String(chunk);
  });

  const code = await new Promise<number | null>((resolve, reject) => {
    const timer = setTimeout(() => {
      child.kill('SIGKILL');
      reject(new Error(`the wrapper did not end within ${timeoutMs} ms:\n${output}`));
    }, timeoutMs);
    child.on('exit', (exitCode) => {
      clearTimeout(timer);
      resolve(exitCode);
    });
  });

  const report = existsSync(reportPath)
    ? (JSON.parse(readFileSync(reportPath, 'utf8')) as Record<string, unknown>)
    : null;

  return { code, elapsedMs: Date.now() - startedAt, output, report };
}

test.describe('run-e2e wrapper ends a run it stopped', () => {
  test('leaves with 86 when the probe threshold stops the suite', async () => {
    const outcome = await runWrapper({ E2E_STACK_FAILURES_TO_ABORT: '2' });

    expect(outcome.code, outcome.output).toBe(86);
    // The whole point is the bound: a few seconds, not the job's 90 minutes.
    expect(outcome.elapsedMs).toBeLessThan(60_000);
    expect(outcome.output).toContain('E2E health probe failed from GitHub runner');
    expect(outcome.output).toContain('exit 86');
    expect(outcome.report?.stopReason).toBe('stack-outage');
    expect(outcome.report?.aborted).toBe(true);
    const probes = outcome.report?.probes as Array<Record<string, unknown>>;
    expect(probes[0]?.durationMs).toEqual(expect.any(Number));
    expect(probes[0]?.networkError).toEqual(expect.any(Array));
    expect(probes[0]?.dns).toMatchObject({ hostname: '127.0.0.1' });
  });

  test('leaves with 86 when a flapping stack never trips the threshold', async () => {
    // `FAILURES_TO_ABORT=999` is what a stack that answers between failures looks
    // like to the streak counter: it never reaches the threshold. The attempt
    // ceiling is the only thing that can end this run.
    const outcome = await runWrapper({
      E2E_STACK_FAILURES_TO_ABORT: '999',
      E2E_STACK_ATTEMPT_CEILING_MS: '3000',
    });

    expect(outcome.code, outcome.output).toBe(86);
    expect(outcome.elapsedMs).toBeLessThan(60_000);
    expect(outcome.output).toContain('E2E attempt ceiling reached (infrastructure guard)');
    expect(outcome.output).toContain('no retry');
    expect(outcome.report?.stopReason).toBe('attempt-ceiling');
    expect(outcome.report?.aborted).toBe(true);
  });
});
