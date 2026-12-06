import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';
import {
  buildMirrorSummary,
  capSummary,
  flattenPlaywrightResults,
  mirrorSummaryLimit,
  renderAbortedSummary,
} from './build-triage-mirror-summary.mjs';

/*
  Daily CI 47628140588 (2026-12-06): the scheduled triage mirror went red because
  the run it mirrored had no `results.json` — the stack watchdog had stopped
  Playwright during an outage of the deployed API. These tests pin the three
  situations the mirror must tell apart, and the one thing it must never do:
  fail because the artifact is incomplete.
*/

function workspace() {
  return mkdtempSync(path.join(tmpdir(), 'triage-mirror-'));
}

function writeReport(dir, name, value) {
  mkdirSync(dir, { recursive: true });
  writeFileSync(path.join(dir, name), typeof value === 'string' ? value : JSON.stringify(value), 'utf8');
}

const resultsReport = {
  suites: [
    {
      title: 'auth.spec.ts',
      file: 'auth.spec.ts',
      specs: [
        {
          title: 'signs in',
          ok: true,
          tests: [{ status: 'passed', results: [{ error: undefined }] }],
        },
        {
          title: 'rejects a wrong password',
          ok: false,
          tests: [
            {
              status: 'unexpected',
              location: { line: 42 },
              results: [{ error: { message: 'expected 401, got 500', stack: 'at auth.spec.ts:42' } }],
            },
          ],
        },
        {
          title: 'skips SSO',
          ok: true,
          tests: [{ status: 'skipped', results: [] }],
        },
      ],
    },
  ],
};

const watchReport = {
  apiUrl: 'https://api.desk.ba101.top',
  aborted: true,
  threshold: 4,
  intervalMs: 15_000,
  probes: [
    { ok: true },
    { ok: true },
    { ok: false },
    { ok: false },
    { ok: false },
    { ok: false },
  ],
  outage: {
    firstAt: '2026-12-06T08:53:41.829Z',
    lastAt: '2026-12-06T09:13:52.211Z',
    recovered: false,
  },
};

test('mirrors the per-test report when the suite finished', () => {
  const dir = workspace();
  try {
    writeReport(dir, 'results.json', resultsReport);
    const summary = buildMirrorSummary({ reportDir: dir, runId: '1' });
    assert.match(summary, /Files in this report \(1\): auth\.spec\.ts/);
    assert.match(summary, /Stats: 1 passed, 1 unexpected, 0 flaky, 1 skipped, 0 not-run\./);
    assert.match(summary, /### auto:42|### auth\.spec\.ts:42 — rejects a wrong password/);
    assert.match(summary, /expected 401, got 500/);
    assert.match(summary, /- skipped: auth\.spec\.ts:\? — skips SSO/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('explains an aborted run from the probe timeline instead of failing', () => {
  const dir = workspace();
  try {
    writeReport(dir, 'stack-watch.json', watchReport);
    const summary = buildMirrorSummary({ reportDir: dir, runId: '47628140588' });
    assert.match(summary, /Run 47628140588 produced \*\*no `results\.json`\*\*/);
    assert.match(summary, /not a product failure and not a mirror failure/);
    assert.match(summary, /\| Probes \| 6 \(4 failed\) \|/);
    assert.match(summary, /\| Failure episodes \| 1 \|/);
    assert.match(summary, /2026-12-06T08:53:41\.829Z to 2026-12-06T09:13:52\.211Z/);
    assert.match(summary, /The watchdog stopped the suite because the stack stopped answering/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('says what is missing when neither file is there', () => {
  const dir = workspace();
  try {
    const summary = buildMirrorSummary({ reportDir: dir, runId: '7' });
    assert.match(summary, /no `results\.json`/);
    assert.match(summary, /`stack-watch\.json` is missing too/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('reports an unreadable results.json without pretending the suite was green', () => {
  const dir = workspace();
  try {
    writeReport(dir, 'results.json', '{ not json');
    const summary = buildMirrorSummary({ reportDir: dir, runId: '9' });
    assert.match(summary, /could not be parsed/);
    assert.doesNotMatch(summary, /No failing tests/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('names the HTML report when the artifact still carries it', () => {
  const summary = renderAbortedSummary({
    runId: '5',
    watch: watchReport,
    hasHtmlReport: true,
  });
  assert.match(summary, /playwright-report\/`, `test-results\//);
});

test('caps the summary at the check-run limit instead of letting GitHub reject it', () => {
  const huge = 'x'.repeat(mirrorSummaryLimit + 5_000);
  const capped = capSummary(huge);
  assert.ok(capped.length <= mirrorSummaryLimit);
  assert.match(capped, /truncated at 60000 characters/);
  assert.equal(capSummary('short'), 'short');
});

test('flattens nested suites and keeps the deepest path', () => {
  const tests = flattenPlaywrightResults({
    suites: [
      {
        title: 'critical',
        file: 'a.spec.ts',
        suites: [
          {
            title: 'group',
            specs: [{ title: 'inner', ok: true, tests: [{ status: 'passed', results: [{}] }] }],
          },
        ],
      },
    ],
  });
  assert.equal(tests.length, 1);
  assert.equal(tests[0].path, 'critical / group');
  assert.equal(tests[0].title, 'inner');
});
