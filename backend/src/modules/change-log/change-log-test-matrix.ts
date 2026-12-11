/*
  W3.84 (`BA-clog-20`): the audit's last remark about this module was not that a
  flow is broken, but that the *claim* "2/2 suitea" was all it had — while the
  module had grown 43 spec files. On a later read that is unreadable in both
  directions: nobody can tell which flow a new spec belongs to, and nobody can tell
  whether a spec was deleted along with the behaviour it proved.

  This module makes the claim checkable. It holds one row per flow the module
  promises, and for each row the specs and the test titles that prove it. The
  spec next to it (`change-log-test-matrix.spec.ts`) reads the module's own spec
  files and fails when:

  - a row names a spec file that does not exist, or a test title that is not in it
    (a rename silently removing the proof);
  - a spec file exists that no flow references (an orphan: either a flow is missing
    from this table or the file is dead);
  - a row carries no evidence, or two rows share an id;
  - a phrase from the audit's "Nisu dokazani" list has no row (`auditFlows`), i.e.
    the sentence this table was written to replace;
  - a `changeLogErrorCodes` entry is not named by any spec, i.e. a refusal exists
    that no test ever asks for by name.

  What it deliberately does not do: measure coverage, run anything, or read the
  implementation. It maps claims to evidence, because that is what was missing.
*/

import { changeLogErrorCodes } from './change-log.constants';

/**
 * The audit's §14 sentence "Nisu dokazani: ..." split into the phrases it names.
 * Every phrase must be discharged by at least one flow — this list is what turns
 * the old prose into something a test can be red about.
 */
export const changeLogAuditFlows = Object.freeze([
  Object.freeze({ id: 'missing-null', phrase: 'missing/null' }),
  Object.freeze({ id: 'empty-containers', phrase: 'empty object/array' }),
  Object.freeze({ id: 'array-insert-reorder', phrase: 'array insert/reorder' }),
  Object.freeze({ id: 'dotted-numeric-keys', phrase: 'dotted/numeric keys' }),
  Object.freeze({ id: 'create-delete', phrase: 'create/delete semantics' }),
  Object.freeze({ id: 'recorder-reason', phrase: 'recorder reason enforcement' }),
  Object.freeze({ id: 'mismatch-invariants', phrase: 'mismatch invariants' }),
  Object.freeze({ id: 'redaction', phrase: 'redaction' }),
  Object.freeze({ id: 'transaction-rollback', phrase: 'transaction rollback' }),
  Object.freeze({ id: 'prisma-persistence-list', phrase: 'Prisma persistence/list' }),
  Object.freeze({ id: 'pagination-auth', phrase: 'pagination/auth' }),
  Object.freeze({ id: 'actor-deletion', phrase: 'actor deletion' }),
  Object.freeze({ id: 'tamper-verification', phrase: 'tamper verification' }),
  Object.freeze({ id: 'retention', phrase: 'retention' }),
  Object.freeze({
    id: 'oversized-deep-cyclic',
    phrase: 'oversized/deep/cyclic/non-JSON input',
  }),
  Object.freeze({
    id: 'cross-module-mutation-coverage',
    phrase: 'cross-module mutation coverage',
  }),
] as const);

export type ChangeLogAuditFlowId = (typeof changeLogAuditFlows)[number]['id'];

export type ChangeLogTestEvidence = {
  /** Spec file name inside `src/modules/change-log/`. */
  readonly spec: string;
  /** Exact `it(...)`/`test(...)` title, as written in that file. */
  readonly test: string;
};

export type ChangeLogTestFlow = {
  /** Stable id, used by the article and the audit table. */
  readonly id: string;
  /** What the flow promises, in one sentence. */
  readonly claim: string;
  /** Audit §14 phrases this flow discharges. Empty for flows added after the audit. */
  readonly auditFlows?: readonly ChangeLogAuditFlowId[];
  readonly evidence: readonly ChangeLogTestEvidence[];
};

const evidence = (spec: string, ...tests: readonly string[]): readonly ChangeLogTestEvidence[] =>
  tests.map((test) => Object.freeze({ spec, test }));

/*
  The table. Rows are grouped by what a reader is looking for: how a diff is
  built, how a row is written, how history is read and how it is proven intact.

  A row may be proved by more than one spec file, and one spec file may appear in
  more than one row (a diff of arrays is also a diff of containers). What may not
  happen is a spec file that appears in no row — that is what `orphanSpecs` reports.
*/
export const changeLogTestMatrix: readonly ChangeLogTestFlow[] = Object.freeze([
  {
    id: 'diff-op-model',
    claim:
      'Absent, null and empty are three different facts, and create/delete keep their direction.',
    auditFlows: ['missing-null', 'empty-containers', 'create-delete'],
    evidence: [
      ...evidence(
        'build-deterministic-diff.missing-null.spec.ts',
        'records a null that was added where nothing existed',
        'records a null that was removed, not a change to null',
        'omits the side that does not exist instead of writing null there',
      ),
      ...evidence(
        'build-deterministic-diff.containers.spec.ts',
        'records an empty object that appeared',
        'records an empty array that disappeared',
        'gives a root primitive a path, which it never had',
      ),
      ...evidence(
        'build-deterministic-diff.spec.ts',
        'emits a stable, path-sorted diff regardless of object key order',
      ),
      ...evidence(
        'change-log-command.spec.ts',
        'keeps the create/delete direction of the snapshots visible in the diff',
      ),
    ],
  },
  {
    id: 'diff-arrays',
    claim: 'A changed list is one replacement, not a shift of every element after it.',
    auditFlows: ['array-insert-reorder'],
    evidence: evidence(
      'build-deterministic-diff.arrays.spec.ts',
      'describes an insert in the middle as one replacement, not a shift of every element',
      'describes a reorder of equal-length lists as one replacement',
      'never emits more than one entry per changed list, whatever the edit was',
    ),
  },
  {
    id: 'diff-pointer-paths',
    claim: 'A key that looks like a path stays a key, because the pointer escapes what it uses.',
    auditFlows: ['dotted-numeric-keys'],
    evidence: [
      ...evidence(
        'build-deterministic-diff.path-collisions.spec.ts',
        'keeps a dotted key and a nested path apart in one diff',
        'escapes a tilde inside a key so the escape itself is reversible',
      ),
      ...evidence(
        'change-log-path.spec.ts',
        'keeps a dotted key apart from a nested path',
        'unescapes in the order that keeps ~1 and ~0 apart',
      ),
      ...evidence(
        'resolve-change-log-path.spec.ts',
        'refuses a legacy dot path instead of guessing which key it meant',
        'keeps "absent" apart from "null"',
      ),
    ],
  },
  {
    id: 'diff-canonical-order',
    claim:
      'Key order is code-point order, total and independent of the runtime collator (W3.81).',
    evidence: evidence(
      'canonical-json-order.spec.ts',
      'orders by code point, not by UTF-16 code unit',
      'agrees with UTF-8 byte order for every pair in a matrix',
      'is a total order: 0 only for the same string',
    ),
  },
  {
    id: 'diff-compaction',
    claim:
      'The stored diff carries the operation and the path, and a reader of any version can still resolve it.',
    evidence: [
      ...evidence(
        'build-persisted-change-log-diff.spec.ts',
        'stores the operation and the path, not a second copy of the value',
        'round-trips: what the writer stored is what the reader reports',
      ),
      ...evidence(
        'parse-persisted-change-log-diff.spec.ts',
        'does not interpret a row written by a newer build',
        'refuses a row whose shape cannot be read, instead of inventing values',
      ),
      ...evidence(
        'read-change-log-diff-entry.spec.ts',
        'reads a legacy entry as replace instead of guessing which side was missing',
      ),
    ],
  },
  {
    id: 'diff-budget',
    claim:
      'A value that is not JSON, or is too deep, wide or large, is refused before it is stored (W3.80).',
    auditFlows: ['oversized-deep-cyclic'],
    evidence: [
      ...evidence(
        'change-log-diff-budget.spec.ts',
        'refuses a value that contains itself',
        'refuses a value deeper than the budget, before anything recurses over it',
        'writes nothing when the payload is over the byte budget',
      ),
      ...evidence(
        'read-json-value.spec.ts',
        'refuses a value that contains itself instead of overflowing the stack',
        'walks deep nesting with heap instead of call frames',
      ),
    ],
  },
  {
    id: 'recorder-invariants',
    claim:
      'The recorder refuses a row that contradicts itself: blank reason, unknown action, mismatched resource, impossible diff.',
    auditFlows: ['recorder-reason', 'mismatch-invariants'],
    evidence: [
      ...evidence(
        'change-log-invariants.spec.ts',
        'refuses a blank or oversized reason',
        'refuses an action that is not in the catalogue',
        'refuses a row and a diff that describe different resources',
      ),
      ...evidence(
        'record-change-log.invariants.spec.ts',
        'writes nothing when the reason is blank',
        'writes nothing when the row describes another resource',
      ),
      ...evidence(
        'require-change-reason.spec.ts',
        'rejects missing, blank, and oversized reasons',
      ),
    ],
  },
  {
    id: 'recorder-transaction',
    claim:
      'The mutation and its history row commit or roll back together; a root client is refused (W3.16).',
    auditFlows: ['transaction-rollback'],
    evidence: [
      ...evidence(
        'record-change-log.transaction.spec.ts',
        'refuses a root client instead of writing a log that commits on its own',
        'rolls the mutation and the log back together when the callback throws',
      ),
      ...evidence(
        'change-log-transaction.integration.spec.ts',
        'commits the mutation and the log together',
        'rolls both back when the callback throws',
      ),
    ],
  },
  {
    id: 'recorder-redaction',
    claim:
      'A secret never reaches the row; the marker and the path do, for every entity type the module writes (W3.20).',
    auditFlows: ['redaction'],
    evidence: [
      ...evidence(
        'change-log-redaction.spec.ts',
        'walks nested objects and arrays and reports the path it redacted',
        'redacts secrets inside a list replaced as one value',
      ),
      ...evidence(
        'change-log-redaction-policy.spec.ts',
        'covers every entity type the module can write',
      ),
      ...evidence(
        'change-log-invariants.integration.spec.ts',
        'never stores a secret-shaped value, only the marker and the path',
      ),
    ],
  },
  {
    id: 'recorder-chain',
    claim:
      'Every row is linked to its partition head and hashed with the actor and correlation ids it was written with (W3.72, W3.78).',
    evidence: [
      ...evidence(
        'append-change-log-chain-entry.spec.ts',
        'starts a partition at the genesis digest',
        'links to the head it read, not to the row it happens to be next to',
        'partitions by entity type so one domain cannot stall another',
      ),
      ...evidence(
        'record-change-log.chain.spec.ts',
        'links the second row to the first and keeps the order strictly increasing',
        'names a replay instead of passing the driver conflict on',
      ),
      ...evidence(
        'compute-change-log-hash.spec.ts',
        'hashes the payload, not the object key order of the caller',
        'commits to the correlation ids in v3 (W3.78)',
      ),
    ],
  },
  {
    id: 'chain-verification',
    claim:
      'A rewritten, removed or reordered row is named by the verifier, and a checkpoint cannot be used to hide one (W3.72).',
    auditFlows: ['tamper-verification'],
    evidence: [
      ...evidence(
        'verify-change-log-chain.spec.ts',
        'names the row whose content no longer matches its hash',
        'names the row that no longer links, i.e. a row was removed or inserted',
        'treats a wrong checkpoint head as a break, not as a fresh chain',
      ),
      ...evidence(
        'verify-change-log-chain.correlation.spec.ts',
        'refuses a sequence that goes backwards inside a partition',
      ),
      ...evidence(
        'change-log-checkpoint.spec.ts',
        'refuses a head that is not a digest instead of verifying against it',
        'counts a covered row by timestamp, then by id',
      ),
    ],
  },
  {
    id: 'append-only-guard',
    claim:
      'The table refuses update, delete and truncate outside a named maintenance session, and actor removal goes through that door (W3.72).',
    auditFlows: ['tamper-verification', 'actor-deletion'],
    evidence: [
      ...evidence(
        'change-log-append-only.integration.spec.ts',
        'refuses an update even when the recorder is bypassed',
        'refuses a delete outside a maintenance session',
        'allows a named rewrite, seals the row and records the statement',
      ),
      ...evidence(
        'enter-change-log-maintenance.spec.ts',
        'refuses an empty reason instead of opening the door quietly',
        'opens its own transaction on a root client, so the setting cannot outlive it',
      ),
      ...evidence(
        'preserve-change-log-actor.spec.ts',
        'copies the id into the immutable subject before the account goes',
        'opens the maintenance session the append-only trigger demands',
      ),
    ],
  },
  {
    id: 'actor-attribution',
    claim:
      'The row keeps who acted as a fact of that moment: a system action is not an anonymous user, and a deleted account is named as deleted (W3.73, W3.82).',
    auditFlows: ['actor-deletion'],
    evidence: [
      ...evidence(
        'change-log-actor.spec.ts',
        'captures a user with the id and the name of this moment',
        'reports a deleted account as deleted but still named',
        'does not call a pre-snapshot row with no actor "deleted"',
      ),
      ...evidence(
        'change-log-actor.integration.spec.ts',
        'keeps the actor when the account is deleted, and says it was deleted',
      ),
    ],
  },
  {
    id: 'correlation-idempotency',
    claim:
      'A row can be matched to the request that caused it, and an idempotent replay is refused instead of recorded twice (W3.78).',
    evidence: [
      ...evidence(
        'change-log-correlation.spec.ts',
        'reads the ambient request id, so a row can be matched to its request',
        'refuses an id that is a payload',
      ),
      ...evidence(
        'change-log-correlation.integration.spec.ts',
        'refuses a replayed idempotent operation instead of recording it twice',
      ),
      ...evidence(
        'change-log-causation-read.spec.ts',
        'answers a query by the reset key with its cause and its batch',
      ),
    ],
  },
  {
    id: 'history-reads',
    claim:
      'A history read is bounded and scoped, and its order has one definition with an id tie-break, so a page boundary cannot skip a row (W3.74, W3.83).',
    auditFlows: ['prisma-persistence-list', 'pagination-auth'],
    evidence: [
      ...evidence(
        'list-change-logs.query.spec.ts',
        'refuses an entity type with no subject and no scope',
        'asks the database for one row more than the page, and reports hasMore',
        'orders by createdAt and then id, so a page boundary cannot skip a row',
      ),
      ...evidence(
        'list-change-logs.spec.ts',
        'shows the name captured at write time, not the current one',
        'still names the actor after the account is gone',
      ),
      ...evidence('change-log-order.spec.ts', 'pages newest first with the id tie-break'),
      ...evidence(
        'change-log-order.guard.spec.ts',
        'takes every change-log order from one place instead of inlining it',
      ),
    ],
  },
  {
    id: 'retention-storage',
    claim:
      'Retention seals before it deletes, never crosses a legal hold, and refuses to purge what no checkpoint covers (W3.76).',
    auditFlows: ['retention'],
    evidence: [
      ...evidence(
        'change-log-retention.spec.ts',
        'refuses to delete without a published checkpoint',
        'replaces the diff with the versioned sealed payload, inside a maintenance session',
        'excludes every entity under a legal hold',
      ),
      ...evidence(
        'change-log-storage-report.spec.ts',
        'is inside the budget when neither limit is exceeded',
        'reads row and byte totals from the database, never the diffs themselves',
      ),
    ],
  },
  {
    id: 'mutation-coverage',
    claim:
      'Every mutation of a logged table reaches a writer or has a written reason why it is not history (W3.79).',
    auditFlows: ['cross-module-mutation-coverage'],
    evidence: [
      ...evidence(
        'change-log-mutation-coverage.spec.ts',
        'gives every mutation of a logged table a disposition',
        'flags a file that mutates a logged table without a log write',
      ),
      ...evidence(
        'change-log-contracts.spec.ts',
        'covers every entity type the change log knows',
        'points every site at a file that exists and writes through recordChangeLog',
      ),
    ],
  },
  {
    id: 'proof-matrix',
    claim:
      'This table itself is checked: every row points at a test that exists, and no spec file of the module is left without a row (W3.84).',
    evidence: evidence(
      'change-log-test-matrix.spec.ts',
      'gives every flow at least one test that really exists in the file it names',
      'leaves no spec file of the module outside the table',
    ),
  },
]);

export type ChangeLogTestSource = {
  /** Spec file name inside `src/modules/change-log/`. */
  readonly path: string;
  readonly source: string;
};

export type ChangeLogTestGap = {
  readonly flow: string;
  readonly spec: string;
  readonly test?: string;
};

export type ChangeLogTestMatrixReport = {
  readonly flows: number;
  readonly specs: number;
  /** Rows naming a spec file that is not there. */
  readonly unknownSpecs: readonly ChangeLogTestGap[];
  /** Rows naming a test title that the file does not contain. */
  readonly unknownTests: readonly ChangeLogTestGap[];
  /** Spec files that no row references. */
  readonly orphanSpecs: readonly string[];
  /** Audit phrases with no row. */
  readonly unmappedAuditFlows: readonly string[];
  /** Rows without evidence, or without a claim. */
  readonly emptyRows: readonly string[];
  /** Ids used twice. */
  readonly duplicateIds: readonly string[];
  readonly covered: boolean;
};

const testTitlePattern =
  /\b(?:it|test)(?:\.[A-Za-z]+)*(?:\s*\([^()]*\))?\s*\(\s*(['"])((?:\\.|(?!\1)[^\\])*)\1/gu;

const unescapeTitle = (raw: string): string =>
  raw
    .replace(/\\u([0-9a-fA-F]{4})/gu, (_, hex: string) => String.fromCharCode(Number.parseInt(hex, 16)))
    .replace(/\\(['"\\])/gu, '$1');

/** Every `it(...)`/`test(...)` title in a spec file, unescaped. */
export function parseChangeLogTestTitles(source: string): readonly string[] {
  const titles: string[] = [];
  for (const match of source.matchAll(testTitlePattern)) {
    titles.push(unescapeTitle(match[2] ?? ''));
  }
  return Object.freeze(titles);
}

/**
 * The proof itself: every row is true against the files it names, no file is
 * orphaned, and every audit phrase has a row.
 */
export function checkChangeLogTestMatrix(
  sources: readonly ChangeLogTestSource[],
  matrix: readonly ChangeLogTestFlow[] = changeLogTestMatrix,
  auditFlows: readonly { readonly id: string }[] = changeLogAuditFlows,
): ChangeLogTestMatrixReport {
  const titles = new Map<string, readonly string[]>();
  for (const source of sources) {
    titles.set(source.path, parseChangeLogTestTitles(source.source));
  }

  const unknownSpecs: ChangeLogTestGap[] = [];
  const unknownTests: ChangeLogTestGap[] = [];
  const referenced = new Set<string>();
  const emptyRows: string[] = [];
  const duplicateIds: string[] = [];
  const seenIds = new Set<string>();
  const mappedAuditFlows = new Set<string>();

  for (const flow of matrix) {
    if (seenIds.has(flow.id)) {
      duplicateIds.push(flow.id);
    }
    seenIds.add(flow.id);
    if (flow.evidence.length === 0 || flow.claim.trim().length === 0) {
      emptyRows.push(flow.id);
    }
    for (const auditFlow of flow.auditFlows ?? []) {
      mappedAuditFlows.add(auditFlow);
    }
    for (const item of flow.evidence) {
      referenced.add(item.spec);
      const fileTitles = titles.get(item.spec);
      if (fileTitles === undefined) {
        unknownSpecs.push({ flow: flow.id, spec: item.spec, test: item.test });
        continue;
      }
      if (!fileTitles.includes(item.test)) {
        unknownTests.push({ flow: flow.id, spec: item.spec, test: item.test });
      }
    }
  }

  const orphanSpecs = [...titles.keys()].filter((path) => !referenced.has(path)).sort();
  const unmappedAuditFlows = auditFlows
    .map((auditFlow) => auditFlow.id)
    .filter((id) => !mappedAuditFlows.has(id));

  return {
    flows: matrix.length,
    specs: sources.length,
    unknownSpecs: Object.freeze(unknownSpecs),
    unknownTests: Object.freeze(unknownTests),
    orphanSpecs: Object.freeze(orphanSpecs),
    unmappedAuditFlows: Object.freeze(unmappedAuditFlows),
    emptyRows: Object.freeze(emptyRows),
    duplicateIds: Object.freeze(duplicateIds),
    covered:
      unknownSpecs.length === 0 &&
      unknownTests.length === 0 &&
      orphanSpecs.length === 0 &&
      unmappedAuditFlows.length === 0 &&
      emptyRows.length === 0 &&
      duplicateIds.length === 0,
  };
}

/**
 * Error codes that no spec names. A refusal nobody asks for by name can be
 * renamed, merged or dropped without a red test — which is how
 * `CHANGE_LOG_CHAIN_RECORD_INVALID` sat unproven until this package.
 */
export function unprovenChangeLogErrorCodes(
  sources: readonly ChangeLogTestSource[],
  codes: Readonly<Record<string, string>> = changeLogErrorCodes,
): readonly string[] {
  const corpus = sources.map((source) => source.source).join('\n');
  return Object.freeze(
    Object.keys(codes)
      .filter((key) => {
        const symbol = new RegExp(`\\bchangeLogErrorCodes\\.${key}\\b`, 'u');
        const literal = new RegExp(`['"]${codes[key]}['"]`, 'u');
        return !symbol.test(corpus) && !literal.test(corpus);
      })
      .sort(),
  );
}
