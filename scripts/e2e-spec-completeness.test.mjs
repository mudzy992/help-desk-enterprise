/*
  "Are all the specs in the nightly run?" — asked on 2026-12-02, after nightly
  46697564948 went red on `04` and the question was whether the run even *sees*
  the files we add.

  The answer the repository gives, once this guard exists:

  * the full run (`schedule`, or `workflow_dispatch` with an empty `specs`) passes
    no filter to Playwright, so **every** file under `e2e/tests` runs — a newly
    written spec is picked up with no list to update;
  * the install-wizard trio (`51`–`53`) is the single deliberate exception: it is
    excluded by `testIgnore` in `e2e/playwright.config.ts` because its own config
    walks a stack whose wizard is still open, and it has a dedicated job
    (`E2E install wizard`, `install_spec=51|52|53`);
  * a spec number must select one file, because `specs=04` (dispatch, triage and
    the PR mapping) is a *number*. Two legacy pairs (`54`, `55`) already overlap;
    they are recorded below so a third one cannot join them silently.

  The guard therefore fails when: a spec file is neither in the full run nor
  explained as an install-wizard spec; when the install-wizard job's glob names
  no file that exists; or when a new duplicate number appears.
*/
import assert from 'node:assert/strict';
import { readdirSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import test from 'node:test';

const repositoryRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const testsDirectory = path.join(repositoryRoot, 'e2e', 'tests');
const playwrightConfig = path.join(repositoryRoot, 'e2e', 'playwright.config.ts');

/** `51`–`53`: excluded from the shared suite on purpose, run by the install-wizard job. */
const installWizardNumbers = new Set(['51', '52', '53']);

/**
 * Legacy overlaps recorded on 2026-12-02. Both pairs are real files and both are
 * run by the full suite; only `specs=<number>` dispatch is ambiguous. Removing the
 * overlap means renaming two files and updating the PR mapping, so it stays an
 * explicit decision instead of something a rename can introduce by accident.
 */
const knownDuplicateNumbers = new Map([
  ['54', ['54-dashboard.spec.ts', '54-shell-responsive.spec.ts']],
  ['55', ['55-reports-sla-closeout.spec.ts', '55-session-refresh-draft.spec.ts']],
]);

function specFiles() {
  return readdirSync(testsDirectory)
    .filter((name) => name.endsWith('.spec.ts'))
    .sort();
}

function numberOf(fileName) {
  return /^(\d+)-/.exec(fileName)?.[1] ?? null;
}

/** The `testIgnore` entry of the shared config, read as text so a rename cannot hide it. */
function testIgnorePatterns() {
  const config = readFileSync(playwrightConfig, 'utf8');
  // Line-based on purpose: the pattern itself contains a character class
  // (`5[1-3]-…`), so a `[^\]]*` body would stop at the first `]`.
  const match = /testIgnore:\s*(\[[^\n]*\])/.exec(config);
  assert.ok(match, 'e2e/playwright.config.ts must declare testIgnore');
  return [...match[1].matchAll(/'([^']+)'/g)].map((item) => item[1]);
}

/**
 * `testIgnore` entry -> RegExp. Character classes are copied verbatim (the shared
 * suite uses `5[1-3]-install-wizard-*.spec.ts`); everything else is escaped.
 */
function globToRegExp(glob) {
  let source = '';
  for (let index = 0; index < glob.length; index += 1) {
    const character = glob[index];
    if (character === '*') {
      source += '.*';
    } else if (character === '?') {
      source += '.';
    } else if (character === '[') {
      const end = glob.indexOf(']', index);
      if (end === -1) {
        source += '\\[';
      } else {
        source += glob.slice(index, end + 1);
        index = end;
      }
    } else {
      source += character.replace(/[.+^${}()|[\]\\]/g, '\\$&');
    }
  }
  return new RegExp(`^${source}$`);
}

test('every spec file either runs in the full suite or is an install-wizard spec', () => {
  const ignored = testIgnorePatterns().map(globToRegExp);
  const excluded = [];
  for (const fileName of specFiles()) {
    const isIgnored = ignored.some((pattern) => pattern.test(fileName));
    if (!isIgnored) continue;
    const number = numberOf(fileName);
    assert.ok(
      number !== null && installWizardNumbers.has(number),
      `${fileName} is excluded from the shared suite by testIgnore, but it is not one of the install-wizard specs ` +
        `(${[...installWizardNumbers].join(', ')}) and no other job runs it.`,
    );
    excluded.push(fileName);
  }
  // The exclusion must exist and must not grow silently.
  assert.equal(excluded.length, installWizardNumbers.size, 'install-wizard exclusion count changed');
});

test('the install-wizard specs exist and are still ignored by the shared suite', () => {
  const ignored = testIgnorePatterns();
  const numbers = new Set(
    specFiles()
      .filter((fileName) => ignored.some((pattern) => globToRegExp(pattern).test(fileName)))
      .map((fileName) => numberOf(fileName)),
  );
  for (const number of installWizardNumbers) {
    assert.ok(numbers.has(number), `install-wizard spec ${number} no longer matches testIgnore`);
  }
});

test('a spec number selects exactly one file, apart from the recorded legacy pairs', () => {
  const byNumber = new Map();
  for (const fileName of specFiles()) {
    const number = numberOf(fileName);
    assert.ok(number !== null, `${fileName} does not start with its number`);
    byNumber.set(number, [...(byNumber.get(number) ?? []), fileName]);
  }
  const duplicates = [...byNumber.entries()].filter(([, files]) => files.length > 1);
  const unexpected = duplicates.filter(([number]) => !knownDuplicateNumbers.has(number));
  assert.deepEqual(
    unexpected.map(([number, files]) => `${number}: ${files.join(', ')}`),
    [],
    'a new duplicate spec number makes `specs=<number>` ambiguous — give the new file a free number',
  );
  for (const [number, files] of knownDuplicateNumbers) {
    assert.deepEqual(
      [...(byNumber.get(number) ?? [])].sort(),
      [...files].sort(),
      `the recorded duplicate pair for ${number} changed — update knownDuplicateNumbers deliberately`,
    );
  }
});

test('a newly added spec is not in any list, and that is the point', () => {
  // The full run passes no filter, so nothing has to list a new file. This test
  // documents the property that makes the answer to "are all specs in the nightly
  // run?" a "yes": the count of runnable files equals the directory minus the
  // install-wizard trio.
  const files = specFiles();
  const ignored = testIgnorePatterns().map(globToRegExp);
  const runnable = files.filter((fileName) => !ignored.some((pattern) => pattern.test(fileName)));
  assert.equal(runnable.length, files.length - installWizardNumbers.size);
  assert.ok(runnable.length >= 55, `only ${runnable.length} specs would run — the suite shrank`);
});
