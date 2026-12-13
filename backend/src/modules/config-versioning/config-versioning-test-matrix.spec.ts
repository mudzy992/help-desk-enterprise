import { readFileSync, readdirSync } from 'node:fs';
import path from 'node:path';
import { configVersioningErrorCodes } from './config-versioning.constants';
import {
  checkConfigVersioningTestMatrix,
  configVersioningAuditFlows,
  configVersioningTestMatrix,
  parseConfigVersioningTestTitles,
  unprovenConfigVersioningErrorCodes,
  type ConfigVersioningMatrixSource,
  type ConfigVersioningTestMatrixRow,
} from './config-versioning-test-matrix';

/*
  W3.93 (`BA-config-versioning-20`): the guard that keeps the matrix honest.

  It reads the module's spec files **from disk** on every run, so it cannot agree with
  a rename it never saw. Five ways to turn it red - each one is a test below with a
  synthetic table:

  1. a row names a spec the module does not contain (evidence deleted);
  2. a row names a test title the spec does not have (evidence renamed);
  3. a spec exists that no row claims (a flow nobody accounts for);
  4. an audit phrase has no row (the sentence the table replaces);
  5. an error code is named by no spec (a refusal nobody can read).

  Plus the boring ones: duplicate row ids, a row with no claim/spec/anchor.
*/

const moduleDirectory = __dirname;

function readModuleSpecs(): readonly ConfigVersioningMatrixSource[] {
  const sources: ConfigVersioningMatrixSource[] = [];
  const own = readdirSync(moduleDirectory, { withFileTypes: true });
  for (const entry of own) {
    if (entry.isFile() && entry.name.endsWith('.spec.ts')) {
      sources.push({
        spec: entry.name,
        source: readFileSync(path.join(moduleDirectory, entry.name), 'utf8'),
      });
    }
    if (entry.isDirectory() && entry.name === 'package') {
      for (const nested of readdirSync(path.join(moduleDirectory, entry.name))) {
        if (!nested.endsWith('.spec.ts')) continue;
        sources.push({
          spec: `package/${nested}`,
          source: readFileSync(path.join(moduleDirectory, entry.name, nested), 'utf8'),
        });
      }
    }
  }
  return sources;
}

const sources = readModuleSpecs();

function row(overrides: Partial<ConfigVersioningTestMatrixRow>): ConfigVersioningTestMatrixRow {
  return {
    id: 'synthetic',
    family: 'fault',
    claim: 'synthetic row',
    auditFlows: ['fault'],
    specs: ['config-version-page.spec.ts'],
    evidence: [
      { spec: 'config-version-page.spec.ts', test: 'reads a cursor only when it is a version number' },
    ],
    ...overrides,
  };
}

describe('config versioning test matrix (W3.93)', () => {
  it('passes for the real module, with every flow mapped and every code named', () => {
    const verdict = checkConfigVersioningTestMatrix(sources);

    expect(verdict.unknownSpecs).toEqual([]);
    expect(verdict.unknownTests).toEqual([]);
    expect(verdict.orphanSpecs).toEqual([]);
    expect(verdict.unmappedAuditFlows).toEqual([]);
    expect(verdict.emptyRows).toEqual([]);
    expect(verdict.duplicateIds).toEqual([]);
    // Sanity: the checker is looking at a module, not at an empty directory.
    expect(verdict.specs).toBeGreaterThan(50);
  });

  it('names every error code the module can answer with', () => {
    expect(unprovenConfigVersioningErrorCodes(sources, configVersioningErrorCodes)).toEqual([]);
  });

  it('fails when a row names a spec the module does not contain', () => {
    const verdict = checkConfigVersioningTestMatrix(
      sources,
      [row({ specs: ['deleted.spec.ts'] })],
      [],
    );

    expect(verdict.unknownSpecs).toEqual(['deleted.spec.ts']);
  });

  it('fails when a row names a test title the spec does not have', () => {
    const verdict = checkConfigVersioningTestMatrix(
      sources,
      [
        row({
          evidence: [{ spec: 'config-version-page.spec.ts', test: 'a title that was renamed away' }],
        }),
      ],
      [],
    );

    expect(verdict.unknownTests).toEqual([
      { spec: 'config-version-page.spec.ts', test: 'a title that was renamed away' },
    ]);
  });

  it('fails when a spec exists that no row claims', () => {
    const verdict = checkConfigVersioningTestMatrix(sources, [row({})], []);

    // Everything except the one spec the synthetic row claims is an orphan.
    expect(verdict.orphanSpecs).toContain('execute-config-rollback.spec.ts');
    expect(verdict.orphanSpecs).not.toContain('config-version-page.spec.ts');
  });

  it('fails when an audit phrase has no row', () => {
    const verdict = checkConfigVersioningTestMatrix(sources, [row({ auditFlows: [] })]);

    expect(verdict.unmappedAuditFlows).not.toEqual([]);
    expect(verdict.unmappedAuditFlows).toContain('parallel-activations');
  });

  it('fails on a duplicate id and on a row that promises nothing', () => {
    const verdict = checkConfigVersioningTestMatrix(
      sources,
      [row({ id: 'twice' }), row({ id: 'twice', claim: '  ', evidence: [] })],
      [],
    );

    expect(verdict.duplicateIds).toEqual(['twice']);
    expect(verdict.emptyRows).toEqual(['twice']);
  });

  it('reads titles through it.each, skip and escaped quotes', () => {
    const titles = parseConfigVersioningTestTitles(
      [
        "it('plain', () => {});",
        "it.each([1, 2])('each %s', () => {});",
        "test.skip(\"quoted \\\"inside\\\"\", () => {});",
        "it('unicode \\u2014 dash', () => {});",
      ].join('\n'),
    );

    expect(titles).toEqual(['plain', 'each %s', 'quoted "inside"', 'unicode — dash']);
  });

  it('says which layer proves each refusal: raised where a unit can reach it, mapped otherwise', () => {
    const refusalRow = configVersioningTestMatrix.find((entry) => entry.id === 'refusal-naming');

    expect(refusalRow).toBeDefined();
    expect(refusalRow?.claim).toContain('podignut');
    expect(refusalRow?.claim).toContain('mapiran');
    // The audit's three words are all answered by a row, not by a paragraph.
    const families = new Set(configVersioningTestMatrix.map((entry) => entry.family));
    expect(families).toEqual(new Set(['concurrency', 'fault', 'parity', 'lifecycle', 'audit', 'api', 'refusal', 'matrix']));
    expect(configVersioningAuditFlows.length).toBeGreaterThanOrEqual(18);
  });
});
