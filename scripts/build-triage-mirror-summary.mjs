/*
  Daily CI 47628140588 (2026-12-06) — the scheduled `E2E triage mirror` job went
  red for a reason that had nothing to do with the product: the CI run it mirrored
  had been **stopped by the stack watchdog** (the deployed API did not answer its
  `/health` probes between 08:53 and 09:13 UTC), Playwright never reached the end
  of its run, and the artifact therefore carried `stack-watch.json` and the HTML
  report but **no `results.json`**. The mirror's publish step read
  `report/results.json` unconditionally, `set -e` turned the missing file into exit
  1, and the diagnostic job blamed itself on top of an infrastructure outage.

  Two rules follow, the same two the stack-outage reporter already follows:

  1. A **diagnostic** job must never fail because the thing it diagnoses is
     missing. It reports what the artifact does contain and exits 0.
  2. It must say **which** situation it is looking at: "the suite was stopped by
     the watchdog" is a different sentence from "the suite ran and everything
     passed", and a silent empty summary would make them look identical.

  When `results.json` exists the behaviour is unchanged (same fields as before:
  files, stats, failing tests, skipped tests). When it does not, the summary is
  built from `stack-watch.json` instead — probe count, failed probes, episodes,
  the outage window and whether the watchdog stopped the run. When neither file
  is there, the summary says exactly that instead of pretending.

  The summary is capped: GitHub rejects a check-run whose `output.summary` is
  longer than 65 535 characters with a 422, which would have been the *second*
  way for this job to fail while reporting someone else's failure.

  Pure data-in/text-out so `build-triage-mirror-summary.test.mjs` can cover it
  offline; the mirror workflow runs the test on every CI run.
*/
import { existsSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { summarizeWatch } from '../e2e/scripts/report-stack-outage.mjs';

/** GitHub's limit for `output.summary` is 65 535 characters; leave room for the marker. */
export const mirrorSummaryLimit = 60_000;

function readJsonIfPresent(file) {
  if (!existsSync(file)) return null;
  try {
    return JSON.parse(readFileSync(file, 'utf8'));
  } catch {
    return { __unreadable: true };
  }
}

/** Every test in the Playwright JSON report, flattened. */
export function flattenPlaywrightResults(report) {
  const out = [];
  const walk = (suite, path) => {
    const here = [...path, suite.title].filter(Boolean).join(' / ');
    for (const child of suite.suites ?? []) walk(child, [...path, suite.title].filter(Boolean));
    for (const spec of suite.specs ?? []) {
      for (const test of spec.tests ?? []) {
        const last = test.results?.[test.results.length - 1];
        out.push({
          file: suite.file ?? '',
          path: here,
          title: spec.title,
          ok: spec.ok === true,
          status: test.status,
          attempts: test.results?.length ?? 0,
          line: test.location?.line ?? '?',
          error: last?.error?.message ?? '',
          stack: (last?.error?.stack ?? '').split('\n').slice(0, 6).join('\n'),
        });
      }
    }
  };
  for (const suite of report?.suites ?? []) walk(suite, []);
  return out;
}

export function renderResultsSummary(report) {
  const tests = flattenPlaywrightResults(report);
  const files = [...new Set(tests.map((test) => test.file).filter(Boolean))];
  const bad = tests.filter((test) => !test.ok && test.status !== 'skipped');
  const skipped = tests.filter((test) => test.status === 'skipped');
  const notRun = tests.filter((test) => ['interrupted', 'didnotrun'].includes(test.status));
  const count = (status) => tests.filter((test) => test.status === status).length;

  const lines = [
    '## E2E triage mirror v2',
    '',
    `Files in this report (${files.length}): ${files.join(', ')}`,
    '',
    `Stats: ${count('passed')} passed, ${count('unexpected')} unexpected, ` +
      `${count('flaky')} flaky, ${count('skipped')} skipped, ${notRun.length} not-run.`,
  ];
  for (const test of bad) {
    lines.push('', `### ${test.file}:${test.line} — ${test.title}`, `- status: ${test.status} after ${test.attempts} attempt(s)`);
    if (test.error) lines.push('```', ...test.error.split('\n').slice(0, 30), '```');
    else if (test.stack) lines.push('```', ...test.stack.split('\n'), '```');
  }
  for (const test of skipped) {
    lines.push('', `- skipped: ${test.file}:${test.line} — ${test.title}`);
  }
  if (bad.length === 0) lines.push('', 'No failing tests in the artifact.');
  return `${lines.join('\n')}\n`;
}

/**
 * The suite never reported: build the summary from the probe timeline. This is
 * the sentence the failing mirror job owed the reader — an outage, named, with
 * its window, instead of a stack trace about a missing file.
 */
export function renderAbortedSummary({ runId, watch, hasHtmlReport }) {
  const lines = ['## E2E triage mirror v2', ''];
  lines.push(
    `Run ${runId} produced **no \`results.json\`**: Playwright did not reach the end of its run, ` +
      'so there is no per-test report to mirror. This is not a product failure and not a mirror failure.',
  );
  if (watch === null) {
    lines.push(
      '',
      '`stack-watch.json` is missing too, so the reason is unknown from the artifact. ' +
        'Open the run log: the stack watchdog and the JSON summarizer both print their findings there.',
    );
    if (hasHtmlReport) lines.push('', 'The HTML report (`playwright-report/`) is in the artifact.');
    return `${lines.join('\n')}\n`;
  }
  const summary = summarizeWatch(watch);
  lines.push('', '### Stack probe timeline', '', '| Field | Value |', '| --- | --- |');
  lines.push(`| API | ${summary.apiUrl} |`);
  lines.push(`| Probes | ${summary.probes} (${summary.failedProbes} failed) |`);
  lines.push(`| Failure episodes | ${summary.episodes} |`);
  lines.push(`| Consecutive-failure threshold | ${summary.threshold ?? 'n/a'} |`);
  lines.push(`| Run stopped by the watchdog | ${summary.aborted} |`);
  if (summary.outage === null) {
    lines.push('| Outage window | none recorded |');
  } else {
    lines.push(
      `| Outage window | ${summary.outage.firstAt ?? 'unknown'} to ${summary.outage.lastAt ?? 'unknown'} |`,
      `| Recovered before the job ended | ${summary.outage.recovered} |`,
    );
  }
  lines.push(
    '',
    summary.aborted
      ? 'The watchdog stopped the suite because the stack stopped answering. Match the window against ' +
        'the deploy/restart history and re-run the E2E job; nothing in this run describes the code.'
      : 'The probe timeline recorded failures without stopping the suite. Treat the tests as the verdict ' +
        'and match the window against the deploy/restart history before calling anything a regression.',
  );
  if (hasHtmlReport) {
    lines.push('', 'The HTML report and traces are in the artifact (`playwright-report/`, `test-results/`).');
  }
  return `${lines.join('\n')}\n`;
}

/** Truncates at the check-run limit instead of letting GitHub answer with a 422. */
export function capSummary(text, limit = mirrorSummaryLimit) {
  if (text.length <= limit) return text;
  const marker = `\n\n… truncated at ${limit} characters; the full report is in the run artifact.\n`;
  return `${text.slice(0, Math.max(0, limit - marker.length))}${marker}`;
}

/** Everything the CLI prints, so the test can assert on the exact text. */
export function buildMirrorSummary({ reportDir, runId }) {
  const results = readJsonIfPresent(path.join(reportDir, 'results.json'));
  const watch = readJsonIfPresent(path.join(reportDir, 'stack-watch.json'));
  const hasHtmlReport = existsSync(path.join(reportDir, 'playwright-report'));
  if (results !== null && results.__unreadable !== true) {
    return capSummary(renderResultsSummary(results));
  }
  const body =
    results === null
      ? renderAbortedSummary({ runId, watch: watch?.__unreadable === true ? null : watch, hasHtmlReport })
      : `## E2E triage mirror v2\n\nRun ${runId} has a \`results.json\` that could not be parsed, so the ` +
        'per-test report cannot be mirrored. The file is in the artifact for inspection.\n';
  return capSummary(body);
}

function main(argv) {
  const reportDir = argv[2] ?? 'report';
  const runId = argv[3] ?? 'unknown';
  process.stdout.write(buildMirrorSummary({ reportDir, runId }));
  return 0;
}

const invokedDirectly =
  process.argv[1] !== undefined &&
  path.resolve(process.argv[1]) === path.resolve(fileURLToPath(import.meta.url));

if (invokedDirectly) {
  process.exitCode = main(process.argv);
}
