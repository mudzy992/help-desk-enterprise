import assert from 'node:assert/strict';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import process from 'node:process';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

const backendRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const repoRoot = path.resolve(backendRoot, '..');
const wrapperPath = path.join(repoRoot, 'ops/run-cli.sh');

function runWrapper(args, environment = {}) {
  const tempRoot = mkdtempSync(path.join(os.tmpdir(), 'run-cli-wrapper-'));
  const bin = path.join(tempRoot, 'bin');
  const captureArgs = path.join(tempRoot, 'args.bin');
  const captureEnv = path.join(tempRoot, 'env.bin');
  const dockerPath = path.join(bin, 'docker');
  try {
    mkdirSync(bin, { recursive: true });
    writeFileSync(dockerPath, [
      '#!/bin/sh',
      'printf \'%s\\0\' "$@" > "$CLI_WRAPPER_CAPTURE_ARGS"',
      'printf \'%s\\0\' "${CLI_ENVIRONMENT-}" "${CLI_NODE_ENV-}" "${CLI_OPERATOR-}" > "$CLI_WRAPPER_CAPTURE_ENV"',
      '',
    ].join('\n'));
    chmodSync(dockerPath, 0o755);
    const result = spawnSync('/bin/sh', [wrapperPath, ...args], {
      cwd: repoRoot,
      encoding: 'utf8',
      env: {
        ...process.env,
        PATH: `${bin}${path.delimiter}${process.env.PATH ?? ''}`,
        OPS_TARGET_ENVIRONMENT: 'staging',
        OPS_OPERATOR: 'operator@example.invalid',
        CLI_WRAPPER_CAPTURE_ARGS: captureArgs,
        CLI_WRAPPER_CAPTURE_ENV: captureEnv,
        ...environment,
      },
    });
    const capturedArgs = existsSync(captureArgs)
      ? readFileSync(captureArgs, 'utf8').split('\0').filter(Boolean)
      : undefined;
    const capturedEnv = existsSync(captureEnv)
      ? readFileSync(captureEnv, 'utf8').split('\0').slice(0, -1)
      : undefined;
    return { ...result, capturedArgs, capturedEnv };
  } finally {
    rmSync(tempRoot, { recursive: true, force: true });
  }
}

function expectedPrefix(command) {
  return [
    'compose', '--profile', 'ops', 'run', '--build', '--rm', '--no-deps', '-i', '-T', 'operator',
    `dist/src/cli/${command}.js`,
  ];
}

test('secrets database subcommands stay positional before the wrapper-injected target flag', () => {
  const status = runWrapper(['secrets', 'status', '--json']);
  assert.equal(status.status, 0, status.stderr);
  assert.deepEqual(status.capturedArgs, [...expectedPrefix('secrets'), 'status', '--environment', 'staging', '--json']);
  assert.deepEqual(status.capturedEnv, ['staging', 'staging', 'operator@example.invalid']);

  const rotate = runWrapper(['secrets', 'reencrypt-mfa', '--apply', '--reason', 'approved rotation']);
  assert.equal(rotate.status, 0, rotate.stderr);
  assert.deepEqual(rotate.capturedArgs, [
    ...expectedPrefix('secrets'), 'reencrypt-mfa', '--environment', 'staging',
    '--apply', '--reason', 'approved rotation',
  ]);
});

test('local secret artifact subcommands receive no unsupported --environment flag', () => {
  const pins = runWrapper(['secrets', 'pins']);
  assert.equal(pins.status, 0, pins.stderr);
  assert.deepEqual(pins.capturedArgs, [...expectedPrefix('secrets'), 'pins']);

  const webhook = runWrapper(['secrets', 'webhook-secret', '--count', '2']);
  assert.equal(webhook.status, 0, webhook.stderr);
  assert.deepEqual(webhook.capturedArgs, [...expectedPrefix('secrets'), 'webhook-secret', '--count', '2']);
});

test('ordinary operator commands get exactly one wrapper-owned target flag', () => {
  const result = runWrapper(['apply-settings', '--dry-run']);
  assert.equal(result.status, 0, result.stderr);
  assert.deepEqual(result.capturedArgs, [
    ...expectedPrefix('apply-settings'), '--environment', 'staging', '--dry-run',
  ]);
});

test('privileged audit replay is routed to the isolated operator image', () => {
  const result = runWrapper(['replay-privileged-audit', '--limit', '50']);
  assert.equal(result.status, 0, result.stderr);
  assert.deepEqual(result.capturedArgs, [
    ...expectedPrefix('replay-privileged-audit'), '--environment', 'staging', '--limit', '50',
  ]);
});

test('read-only service-form inventory and workbook stdin use the reviewed wrapper syntax', () => {
  const inventory = runWrapper(['classify-service-form-patterns']);
  assert.equal(inventory.status, 0, inventory.stderr);
  assert.deepEqual(inventory.capturedArgs, [
    ...expectedPrefix('classify-service-form-patterns'), '--environment', 'staging',
  ]);

  const importPreview = runWrapper([
    'assets-import', '--type', 'laptop', '--file', '-', '--name', 'x.xlsx', '--mode', 'upsert', '--dry-run',
  ]);
  assert.equal(importPreview.status, 0, importPreview.stderr);
  assert.deepEqual(importPreview.capturedArgs, [
    ...expectedPrefix('assets-import'), '--environment', 'staging',
    '--type', 'laptop', '--file', '-', '--name', 'x.xlsx', '--mode', 'upsert', '--dry-run',
  ]);
});

test('positional subcommands remain first for CLIs that parse argv[0] as the operation', () => {
  const commands = [
    ['change-log-integrity', 'trace', '--request', 'req-123'],
    ['change-log-retention', 'storage', '--json'],
    ['config-package', 'export', '--version', '3'],
    ['config-version-snapshots', 'verify', '--limit', '20'],
  ];
  for (const [command, subcommand, ...flags] of commands) {
    const result = runWrapper([command, subcommand, ...flags]);
    assert.equal(result.status, 0, result.stderr);
    assert.deepEqual(result.capturedArgs, [
      ...expectedPrefix(command), subcommand, '--environment', 'staging', ...flags,
    ]);
  }
});

test('wrapper rejects caller-supplied environment flags and runner-only commands before Compose', () => {
  for (const args of [
    ['reset-mfa', '--environment=production'],
    ['reset-mfa', '--environment', 'production'],
  ]) {
    const duplicate = runWrapper(args);
    assert.equal(duplicate.status, 2);
    assert.match(duplicate.stderr, /Do not pass --environment/u);
    assert.equal(duplicate.capturedArgs, undefined);
  }

  const missingTarget = runWrapper(['reset-mfa'], { OPS_TARGET_ENVIRONMENT: '' });
  assert.equal(missingTarget.status, 2);
  assert.match(missingTarget.stderr, /OPS_TARGET_ENVIRONMENT must be explicitly set/u);
  assert.equal(missingTarget.capturedArgs, undefined);

  const actor = runWrapper(['ensure-e2e-actors']);
  assert.equal(actor.status, 2);
  assert.match(actor.stderr, /runner-only/u);
  assert.equal(actor.capturedArgs, undefined);
});
