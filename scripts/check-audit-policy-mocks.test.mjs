import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";

import { collectViolations, statementEnd } from "./check-audit-policy-mocks.mjs";

function fixture(files) {
  const root = mkdtempSync(path.join(tmpdir(), "audit-mock-guard-"));
  for (const [relative, content] of Object.entries(files)) {
    const file = path.join(root, relative);
    mkdirSync(path.dirname(file), { recursive: true });
    writeFileSync(file, content);
  }
  return root;
}

const validate = (file) => collectViolations(path.dirname(file), { files: [file] });

const bareMock = `jest.mock('./record-group-change', () => ({ recordGroupChange: jest.fn() }));\n`;

const doubleMock = `jest.mock('./record-group-change', () => {
  const { createAuditWriterDouble } = jest.requireActual('../../test-support/audit-writer-double');
  return {
    recordGroupChange: jest.fn(
      createAuditWriterDouble(
        'recordGroupChange',
        jest.requireActual('./record-group-change').recordGroupChange,
      ).run,
    ),
  };
});\n`;

test('a bare jest.fn() mock of an audit writer is a violation', () => {
  const root = fixture({ "backend/src/modules/groups/delete-group.spec.ts": bareMock });
  try {
    const violations = validate(path.join(root, "backend/src/modules/groups/delete-group.spec.ts"));
    assert.equal(violations.length, 1);
    assert.match(violations[0], /gasi audit politiku/);
    assert.match(violations[0], /createAuditWriterDouble/);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('the validating double is accepted', () => {
  const root = fixture({ "backend/src/modules/groups/delete-group.spec.ts": doubleMock });
  try {
    assert.deepEqual(
      validate(path.join(root, "backend/src/modules/groups/delete-group.spec.ts")),
      [],
    );
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('double-quoted and multi-line mocks are checked as well', () => {
  const source = `jest.mock(\n  "../audit-log/record-audit-entry",\n  () => ({ recordAuditEntry: jest.fn() }),\n);\n`;
  const root = fixture({ "backend/src/modules/changes/x.spec.ts": source });
  try {
    const violations = validate(path.join(root, "backend/src/modules/changes/x.spec.ts"));
    assert.equal(violations.length, 1);
    assert.match(violations[0], /record-audit-entry/);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('overriding the mock with mockResolvedValue strips the validation and fails', () => {
  const source = `${doubleMock}\njest.mocked(recordGroupChange).mockResolvedValue(undefined);\n`;
  const root = fixture({ "backend/src/modules/groups/delete-group.spec.ts": source });
  try {
    const violations = validate(path.join(root, "backend/src/modules/groups/delete-group.spec.ts"));
    assert.equal(violations.length, 1);
    assert.match(violations[0], /briše validaciju/);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('an override that chains the real double stays allowed', () => {
  const source = `${doubleMock}
jest.mocked(recordGroupChange).mockImplementation(async (client, entry) => {
  await getAuditWriterDouble('recordGroupChange').run(client, entry);
});
`;
  const root = fixture({ "backend/src/modules/groups/delete-group.spec.ts": source });
  try {
    assert.deepEqual(
      validate(path.join(root, "backend/src/modules/groups/delete-group.spec.ts")),
      [],
    );
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('mockClear() keeps the implementation and is allowed', () => {
  const source = `${doubleMock}\nbeforeEach(() => { jest.mocked(recordGroupChange).mockClear(); });\n`;
  const root = fixture({ "backend/src/modules/groups/delete-group.spec.ts": source });
  try {
    assert.deepEqual(
      validate(path.join(root, "backend/src/modules/groups/delete-group.spec.ts")),
      [],
    );
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('non-audit mocks are not reported', () => {
  const root = fixture({
    "backend/src/modules/groups/delete-group.spec.ts":
      "jest.mock('./load-group-record', () => ({ loadGroupRecord: jest.fn() }));\n",
  });
  try {
    assert.deepEqual(
      validate(path.join(root, "backend/src/modules/groups/delete-group.spec.ts")),
      [],
    );
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('statementEnd survives braces, quotes and nested calls inside the factory', () => {
  const source = `jest.mock('./record-group-change', () => ({ recordGroupChange: jest.fn((input) => ({ text: ')' })) }));\nconst after = 1;\n`;
  const end = statementEnd(source, 0);
  assert.ok(end > 0);
  assert.match(source.slice(0, end + 1), /^\s*jest\.mock\(/);
  assert.equal(source.slice(end + 1, end + 2), ";");
});
