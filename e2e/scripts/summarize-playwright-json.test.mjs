import assert from 'node:assert/strict';
import { test } from 'node:test';
import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import {
  classifyFailure,
  collectFailures,
  collectFlaky,
  collectSkipped,
  errorDetail,
  firstErrorLine,
  formatSummary,
  isFreshWatch,
  readStackWatch,
  stackOutageWindow,
  triageSpecNumbers,
} from './summarize-playwright-json.mjs';

function reportWith({ specs }) {
  return {
    stats: { expected: 0, unexpected: 0, flaky: 0, skipped: 0 },
    suites: [
      {
        title: '20 privacy',
        file: '/home/runner/work/repo/e2e/tests/20-privacy.spec.ts',
        specs,
      },
    ],
  };
}

const failedSpec = (title, line, message, attempts = 1) => ({
  title,
  line,
  tests: [
    {
      results: Array.from({ length: attempts }, () => ({
        status: 'failed',
        error: { message },
      })),
    },
  ],
});

const flakySpec = (title, line, message) => ({
  title,
  line,
  tests: [
    {
      status: 'flaky',
      results: [
        { status: 'failed', error: { message } },
        { status: 'passed' },
      ],
    },
  ],
});

const passedSpec = (title) => ({
  title,
  line: 1,
  tests: [{ results: [{ status: 'passed' }] }],
});

const skippedSpec = (title) => ({
  title,
  line: 1,
  tests: [{ status: 'skipped', results: [{ status: 'skipped' }] }],
});

test('firstErrorLine strips ANSI codes and keeps the first line', () => {
  const message = '\u001b[31mError: expect(received).toBe(expected)\u001b[0m\n\nExpected: 200\nReceived: 403';
  assert.equal(firstErrorLine({ message }), 'Error: expect(received).toBe(expected)');
});

test('firstErrorLine survives missing and empty errors', () => {
  assert.equal(firstErrorLine(undefined), '(no error message)');
  assert.equal(firstErrorLine({ message: '' }), '(empty error message)');
});

test('collectFailures skips passing specs and keeps retries', () => {
  const report = reportWith({
    specs: [
      failedSpec('a DSR travels the timeline', 41, 'boom', 2),
      passedSpec('retention preview'),
    ],
  });
  const failures = collectFailures(report);
  assert.equal(failures.length, 1);
  assert.equal(failures[0].file, '20-privacy.spec.ts');
  assert.equal(failures[0].line, 41);
  assert.equal(failures[0].title, '20 privacy › a DSR travels the timeline');
  assert.equal(failures[0].retries, 1);
});

test('collectFailures separates tests that pass on retry from final unexpected failures', () => {
  const report = reportWith({
    specs: [
      failedSpec('still fails after retry', 41, 'Error: persistent', 2),
      flakySpec('passes on retry', 42, 'Error: first attempt timed out'),
    ],
  });
  assert.equal(collectFailures(report).length, 1);
  assert.equal(collectFailures(report)[0].title, '20 privacy › still fails after retry');
  assert.deepEqual(collectFlaky(report).map((item) => item.title), ['20 privacy › passes on retry']);
});

test('formatSummary reports a clean run without a failure list', () => {
  const text = formatSummary(
    { stats: { expected: 70, unexpected: 0, flaky: 0, skipped: 0 }, suites: [] },
    'results.json',
  );
  assert.match(text, /70 passed, 0 failed, 0 flaky, 0 skipped/);
  assert.match(text, /No failures/);
});

test('formatSummary lists every failure with file and first error line', () => {
  const text = formatSummary(
    reportWith({
      specs: [failedSpec('a DSR travels the timeline', 41, 'Error: expected 200, received 403')],
    }),
  );
  assert.match(text, /FAIL 20-privacy\.spec\.ts:41 — 20 privacy › a DSR travels the timeline/);
  assert.match(text, /Error: expected 200, received 403/);
});

test('formatSummary lists all failing tests before bounding noisy error details', () => {
  const text = formatSummary(
    reportWith({
      specs: [
        failedSpec('incident notification poll', 50, `Error: ${'x'.repeat(6_000)}\nExpected: status.incidentResolved`),
        failedSpec('plain user authorization', 80, 'Error: expected 403, received 400'),
        failedSpec('transfer required switch', 100, 'Error: expected 409, received 400'),
      ],
    }),
  );
  const first = text.indexOf('FAIL 20-privacy.spec.ts:50');
  const second = text.indexOf('FAIL 20-privacy.spec.ts:80');
  const third = text.indexOf('FAIL 20-privacy.spec.ts:100');
  const details = text.indexOf('Failure detail excerpts:');
  assert.ok(first >= 0 && first < second && second < third && third < details, text);
  assert.ok(!text.includes('x'.repeat(1_000)), 'the noisy first line is bounded');
  assert.match(text, /Expected: status\.incidentResolved/);
});

test('formatSummary reports flaky and skipped tests separately from unexpected failures', () => {
  const report = reportWith({
    specs: [
      flakySpec('eventually connects', 51, 'Error: UND_ERR_CONNECT_TIMEOUT'),
      skippedSpec('optional install wizard'),
    ],
  });
  report.stats = { expected: 0, unexpected: 0, flaky: 1, skipped: 1 };
  const text = formatSummary(report);
  assert.match(text, /No unexpected failures; 1 flaky test\(s\) recovered on retry/);
  assert.match(text, /FLAKY 20-privacy\.spec\.ts:51 — 20 privacy › eventually connects/);
  assert.match(text, /SKIPPED 1 test\(s\)/);
  assert.doesNotMatch(text, /^FAIL /m);
});

test('errorDetail keeps the lines that explain the failure', () => {
  const message = [
    'Error: expect(received).toMatch(expected)',
    '',
    'Expected pattern: /^\\[HD-2026-000123\\] /',
    'Received string:  "[HD-2026-000124] Nova poruka"',
  ].join('\n');
  const detail = errorDetail({ message });
  assert.equal(detail.length, 2);
  assert.match(detail[0], /Expected pattern/);
  assert.match(detail[1], /Received string/);
});

test('errorDetail bounds long output and says where the rest is', () => {
  const message = ['Error: axe', ...Array.from({ length: 40 }, (_, index) => `  serious rule-${index}`)].join('\n');
  const detail = errorDetail({ message }, 5);
  assert.equal(detail.length, 6);
  assert.match(detail.at(-1), /35 more line\(s\)/);
});

test('errorDetail survives missing errors', () => {
  assert.deepEqual(errorDetail(undefined), []);
  assert.deepEqual(errorDetail({ message: '' }), []);
});

test('formatSummary prints detail lines and never hides a skip', () => {
  const text = formatSummary(
    reportWith({
      specs: [
        failedSpec(
          'API: preview hides confidential data',
          33,
          'Error: expect(received).toMatch(expected)\nExpected pattern: /^\\[HD-2026-000123\\] /\nReceived string: "[HD-2026-000124]"',
        ),
        skippedSpec('send test to me (e-mail channel disabled)'),
      ],
    }),
  );
  assert.match(text, /FAIL 20-privacy\.spec\.ts:33/);
  assert.ok(text.includes(String.raw`Expected pattern: /^\[HD-2026-000123\] /`), text);
  assert.ok(text.includes('Received string: "[HD-2026-000124]"'), text);
  assert.match(text, /SKIPPED 1 test\(s\) — a skip is not a pass:/);
  assert.match(text, /send test to me \(e-mail channel disabled\)/);
});

test('collectSkipped lists every skipped test with its suite trail', () => {
  const skipped = collectSkipped(
    reportWith({ specs: [passedSpec('fine'), skippedSpec('needs SMTP')] }),
  );
  assert.deepEqual(skipped, ['20 privacy › needs SMTP']);
});

test('triageSpecNumbers lists the failing spec files once, in numeric order', () => {
  assert.deepEqual(
    triageSpecNumbers([
      { file: '22-accessibility.spec.ts' },
      { file: '10-forward-cross-ou.spec.ts' },
      { file: '22-accessibility.spec.ts' },
      { file: 'install.setup.ts' },
    ]),
    ['10', '22'],
  );
  assert.deepEqual(triageSpecNumbers([]), []);
});

test('formatSummary prints the ready-to-copy triage dispatch line', () => {
  const text = formatSummary(
    reportWith({ specs: [failedSpec('a', 1, 'boom'), failedSpec('b', 2, 'boom'), failedSpec('c', 3, 'boom')] }),
  );
  assert.match(text, /NEXT TRIAGE RUN: specs=20 /);
});

// ── Nightly run 44049572740 (2026-11-17): the proxy page must not read as a
//    product regression, and the triage line must not point at it. ─────────────

const proxyPageMessage =
  'ApiRequestError: HTTP_503: <!DOCTYPE html>\n<html lang="en">\n<head>\n<title>Site not available</title>';

const outageWindow = {
  firstAt: '2026-11-17T09:14:00.000Z',
  lastAt: '2026-11-17T09:38:00.000Z',
  recovered: false,
  aborted: true,
  apiUrl: 'https://api.example.test',
};

test('classifyFailure tags the hosting layer page as a stack failure', () => {
  assert.equal(classifyFailure({ error: proxyPageMessage, detail: [] }), 'stack');
  assert.equal(
    classifyFailure({ error: 'Error: NETWORK GET /problems failed: fetch failed — the API at https://api.example.test was not reachable from the runner.', detail: [] }),
    'stack',
  );
  assert.equal(
    classifyFailure({ error: 'ApiRequestError: STACK_UNAVAILABLE: GET /auth/security was answered by the reverse proxy', detail: [] }),
    'stack',
  );
  assert.equal(
    classifyFailure({ error: "Error: expect(locator).toBeVisible() failed\n  Expected: visible\n  Received: hidden", detail: [] }),
    'product',
  );
});

test('classifyFailure only calls a timeout a suspect when the stack was down', () => {
  const timeout = { status: 'timedOut', error: 'Test timeout of 90000ms exceeded.', detail: [] };
  assert.equal(classifyFailure(timeout), 'product');
  assert.equal(classifyFailure(timeout, { stackOutage: true }), 'stack-suspect');
});

test('formatSummary names the outage window instead of 18 regressions', () => {
  const text = formatSummary(
    reportWith({
      specs: [
        failedSpec('catalog, SLA and routing', 130, proxyPageMessage),
        failedSpec('docs smoke', 6, 'Test timeout of 90000ms exceeded.'),
        failedSpec('problem lifecycle', 45, 'Error: expect(locator).toBeVisible() failed'),
      ],
    }),
    'results.json',
    { stackOutage: { ...outageWindow, probes: [{ ok: false, httpStatus: null, durationMs: 10000, error: 'UND_ERR_CONNECT_TIMEOUT', dns: { addresses: [{ address: '192.0.2.10', family: 4 }] } }] } },
  );
  assert.match(text, /E2E health-probe prekid — rezultat vrijedi za mrežni put s GitHub runnera/);
  assert.match(text, /https:\/\/api\.example\.test\/health failed from 2026-11-17T09:14:00\.000Z/);
  assert.match(text, /recovered before the job ended: no/);
  assert.match(text, /bez HTTP odgovora za 10000 ms/);
  assert.match(text, /IPv4 192\.0\.2\.10/);
  assert.match(text, /nije dokaz dostupnosti ili nedostupnosti iz korisničkih mreža/);
  assert.match(text, /stopped by the stack watchdog/);
  assert.match(text, /1 test failure\(s\) odgovaraju greškama posrednika ili mrežnog puta/);
  assert.match(text, /probably the same outage: 20-privacy\.spec\.ts:6/);
  assert.match(text, /FAIL 20-privacy\.spec\.ts:130 .*\[stack\]/);
  assert.match(text, /FAIL 20-privacy\.spec\.ts:6 .*\[stack-suspect\]/);
  // The one real regression still gets the triage line; the two stack failures do not.
  assert.match(text, /NEXT TRIAGE RUN: specs=20 /);
  const triageLine = text.split('\n').find((line) => line.startsWith('NEXT TRIAGE RUN'));
  assert.ok(triageLine !== undefined);
});

test('formatSummary keeps the product triage line off stack-only failures', () => {
  const text = formatSummary(reportWith({ specs: [failedSpec('catalog', 130, proxyPageMessage)] }), 'results.json', {
    stackOutage: outageWindow,
  });
  assert.doesNotMatch(text, /NEXT TRIAGE RUN/);
  assert.match(text, /CI runner nije dobio valjan odgovor/);
});

test('formatSummary prints the outage even when not one test failed', () => {
  const text = formatSummary(reportWith({ specs: [passedSpec('fine')] }), 'results.json', {
    stackOutage: { ...outageWindow, aborted: false, recovered: true },
  });
  assert.match(text, /No test failed in that window/);
  assert.doesNotMatch(text, /CI runner nije dobio valjan odgovor/);
});

test('formatSummary still labels a proxy page when no watchdog report exists', () => {
  const text = formatSummary(reportWith({ specs: [failedSpec('catalog', 130, proxyPageMessage)] }));
  assert.match(text, /E2E health-probe prekid — rezultat vrijedi za mrežni put s GitHub runnera/);
  assert.match(text, /No stack-watch\.json for this run/);
  assert.match(text, /\[stack\]/);
  assert.doesNotMatch(text, /\[stack-suspect\]/, 'without a window a timeout is never called a suspect');
  assert.doesNotMatch(text, /NEXT TRIAGE RUN/);
});

test('isFreshWatch rejects a stack-watch.json left over from an earlier run', () => {
  const report = { stats: { startTime: '2026-11-17T08:50:56.000Z' } };
  assert.equal(isFreshWatch({ startedAt: '2026-11-17T08:50:40.000Z' }, report), true);
  assert.equal(isFreshWatch({ startedAt: '2026-11-10T08:50:40.000Z' }, report), false);
  assert.equal(isFreshWatch({}, report), true, 'an older report has no startedAt — trust the file');
  assert.equal(isFreshWatch({ startedAt: '2026-11-17T08:50:40.000Z' }, {}), true);
});

test('stackOutageWindow maps the watchdog report and tolerates what is not there', () => {
  const dir = mkdtempSync(path.join(tmpdir(), 'e2e-watch-'));
  const good = path.join(dir, 'stack-watch.json');
  writeFileSync(
    good,
    JSON.stringify({
      aborted: true,
      apiUrl: 'https://api.example.test',
      outage: { firstAt: '2026-11-17T09:14:00.000Z', lastAt: '2026-11-17T09:38:00.000Z', durationMs: 1_440_000, recovered: false },
      probes: [],
    }),
    'utf8',
  );
  assert.deepEqual(stackOutageWindow(readStackWatch(good)), {
    firstAt: '2026-11-17T09:14:00.000Z',
    lastAt: '2026-11-17T09:38:00.000Z',
    recovered: false,
    aborted: true,
    apiUrl: 'https://api.example.test',
    probes: [],
  });

  const broken = path.join(dir, 'broken.json');
  writeFileSync(broken, '{ not json', 'utf8');
  assert.equal(readStackWatch(broken), null);
  assert.equal(stackOutageWindow(null), null);
  assert.equal(stackOutageWindow({ outage: null }), null);
  assert.equal(stackOutageWindow({}), null);
});
