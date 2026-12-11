import { readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";

import {
  changeLogAuditFlows,
  changeLogTestMatrix,
  checkChangeLogTestMatrix,
  parseChangeLogTestTitles,
  unprovenChangeLogErrorCodes,
  type ChangeLogTestFlow,
  type ChangeLogTestSource,
} from "./change-log-test-matrix";

/*
  W3.84 (`BA-clog-20`): the audit's §14 said "2/2 suitea prošla" and then listed
  sixteen flows as "Nisu dokazani". The list was already out of date when it was
  written, and nothing in the repository could tell — a table that is never read is
  prose, not proof.

  This spec is what reads it. It takes the module's own spec files from disk, so it
  cannot agree with a rename it did not see, and it fails in five different ways:

  - a row names a test title that no longer exists (the proof was renamed away);
  - a spec file exists that no row mentions (the table forgot a behaviour, or the
    file is dead);
  - an audit phrase has no row (the sentence this table replaces);
  - a row is empty or two rows share an id (the table is not readable);
  - a `changeLogErrorCodes` entry is not named by any spec (a refusal nobody asks
    for by name — exactly how `CHANGE_LOG_CHAIN_RECORD_INVALID` stayed unproven).

  The last group of tests feeds the checker synthetic rows on purpose: a guard that
  cannot be red proves nothing about what it watches.
*/

const changeLogDirectory = join(__dirname);

function specSources(): readonly ChangeLogTestSource[] {
  return readdirSync(changeLogDirectory)
    .filter((name) => name.endsWith(".spec.ts"))
    .sort()
    .map((name) => ({
      path: name,
      source: readFileSync(join(changeLogDirectory, name), "utf8"),
    }));
}

const sources = specSources();

const flow = (
  id: string,
  evidence: readonly { readonly spec: string; readonly test: string }[],
  auditFlows?: readonly string[],
): ChangeLogTestFlow => ({
  id,
  claim: `Synthetic row ${id}.`,
  auditFlows: auditFlows as ChangeLogTestFlow["auditFlows"],
  evidence,
});

describe("change-log test matrix (W3.84)", () => {
  it("gives every flow at least one test that really exists in the file it names", () => {
    const report = checkChangeLogTestMatrix(sources);

    expect(report.unknownSpecs).toEqual([]);
    expect(report.unknownTests).toEqual([]);
    expect(report.flows).toBe(changeLogTestMatrix.length);
    expect(report.specs).toBe(sources.length);
  });

  it("leaves no spec file of the module outside the table", () => {
    const report = checkChangeLogTestMatrix(sources);

    // An orphan is either a behaviour nobody mapped or a file that proves nothing
    // any more; both are red here, with the name of the file.
    expect(report.orphanSpecs).toEqual([]);
  });

  it("discharges every phrase the audit used to call unproven", () => {
    const report = checkChangeLogTestMatrix(sources);

    expect(report.unmappedAuditFlows).toEqual([]);
    expect(changeLogAuditFlows).toHaveLength(16);
  });

  it("names every refusal code in at least one spec", () => {
    // Was red before this package: `CHANGE_LOG_CHAIN_RECORD_INVALID` was thrown by
    // the checkpoint reader and asserted only as `toThrow(ChangeLogError)`.
    expect(unprovenChangeLogErrorCodes(sources)).toEqual([]);
  });

  it("reads the table as a whole, not row by row", () => {
    const report = checkChangeLogTestMatrix(sources);

    expect(report.covered).toBe(true);
    expect(report.emptyRows).toEqual([]);
    expect(report.duplicateIds).toEqual([]);
    expect(report.flows).toBeGreaterThanOrEqual(17);
  });

  it("refuses a row whose test title is gone", () => {
    const report = checkChangeLogTestMatrix(
      [{ path: "a.spec.ts", source: "it('one real title', () => {});" }],
      [flow("f", [{ spec: "a.spec.ts", test: "one real title" }, { spec: "a.spec.ts", test: "renamed away" }])],
    );

    expect(report.unknownTests).toEqual([
      { flow: "f", spec: "a.spec.ts", test: "renamed away" },
    ]);
    expect(report.covered).toBe(false);
  });

  it("refuses a row that names a spec file which does not exist", () => {
    const report = checkChangeLogTestMatrix(
      [{ path: "a.spec.ts", source: "it('one real title', () => {});" }],
      [flow("f", [{ spec: "deleted.spec.ts", test: "one real title" }])],
    );

    expect(report.unknownSpecs).toEqual([
      { flow: "f", spec: "deleted.spec.ts", test: "one real title" },
    ]);
  });

  it("refuses a spec file that the table forgot", () => {
    const report = checkChangeLogTestMatrix(
      [
        { path: "a.spec.ts", source: "it('one real title', () => {});" },
        { path: "b.spec.ts", source: "it('another title', () => {});" },
      ],
      [flow("f", [{ spec: "a.spec.ts", test: "one real title" }])],
    );

    expect(report.orphanSpecs).toEqual(["b.spec.ts"]);
  });

  it("refuses a duplicated id and an empty row", () => {
    const report = checkChangeLogTestMatrix(
      [{ path: "a.spec.ts", source: "it('one real title', () => {});" }],
      [
        flow("same", [{ spec: "a.spec.ts", test: "one real title" }]),
        flow("same", []),
      ],
    );

    expect(report.duplicateIds).toEqual(["same"]);
    expect(report.emptyRows).toEqual(["same"]);
  });

  it("refuses an audit phrase that no row discharges", () => {
    const report = checkChangeLogTestMatrix(
      [{ path: "a.spec.ts", source: "it('one real title', () => {});" }],
      [flow("f", [{ spec: "a.spec.ts", test: "one real title" }], ["missing-null"])],
      changeLogAuditFlows,
    );

    expect(report.unmappedAuditFlows).toContain("retention");
    expect(report.unmappedAuditFlows).not.toContain("missing-null");
  });

  it("reads titles through every spelling the specs use, and unescapes them", () => {
    const titles = parseChangeLogTestTitles(
      [
        "it('plain', () => {});",
        'it("double quoted", () => {});',
        "it.each([1])('table row %s', () => {});",
        "test.skip('skipped on purpose', () => {});",
        "it('sorts a copy, not the caller\\u2019s array', () => {});",
        "it('keeps the apostrophe \\' inside', () => {});",
      ].join("\n"),
    );

    expect(titles).toEqual([
      "plain",
      "double quoted",
      "table row %s",
      "skipped on purpose",
      "sorts a copy, not the caller’s array",
      "keeps the apostrophe ' inside",
    ]);
  });

  it("does not count a mention of a code as a proof of that code", () => {
    // A comment or a docstring naming the code is not a test that asks for it;
    // only `changeLogErrorCodes.<key>` in a spec counts. Nothing to fake here — the
    // helper looks for the symbol — so this pins the behaviour on a real key.
    const withoutCode: ChangeLogTestSource[] = [
      { path: "a.spec.ts", source: "it('uses the constants file', () => {});" },
    ];

    expect(unprovenChangeLogErrorCodes(withoutCode, { sample: "SAMPLE_CODE" })).toEqual([
      "sample",
    ]);
    expect(
      unprovenChangeLogErrorCodes(
        [{ path: "a.spec.ts", source: "expect(run).toThrow(changeLogErrorCodes.sample);" }],
        { sample: "SAMPLE_CODE" },
      ),
    ).toEqual([]);
  });
});
