import assert from 'node:assert/strict';
import test from 'node:test';
import {
  checkCliSafetyManifest,
  collectCliCallNames,
  inspectCliRuntimeSurface,
  inspectCliSafetyManifest,
} from './check-cli-safety-manifest.mjs';

const budget = {
  maxStatements: 25,
  maxRowsPerChunk: 20,
  statementTimeoutMs: 1_000,
  lockTimeoutMs: 500,
  idleInTransactionTimeoutMs: 500,
  transactionTimeoutMs: 1_000,
  maxRuntimeMs: 2_000,
};

const safeSource = `
import { resolveCliInvocation } from './safety/cli-invocation';
import { cliBudgetFor, } from './safety/cli-command-manifest';
import { createCliPrismaClient } from './safety/cli-database';
import { runCliCommandWithAudit } from './safety/cli-operator-audit';
export function main() {
  resolveCliInvocation({});
  cliBudgetFor('sample');
  createCliPrismaClient({});
  return runCliCommandWithAudit({});
}
`;

function fixture({
  source = safeSource,
  extraSources = {},
  entry = {},
  supportFiles = [],
  packageScripts = {},
  seedEntrypoint = {
    source: 'src/seed-database.ts',
    mode: 'bootstrap',
    packageScripts: ['db:seed', 'db:init'],
  },
} = {}) {
  const sampleEntry = {
    commandVersion: 1,
    command: 'sample',
    source: 'src/cli/sample.ts',
    mode: 'guarded-write',
    database: true,
    packageScripts: ['cli:sample'],
    budget,
    operations: { apply: 'guarded-write' },
    safety: 'shared-invocation',
    boundary: 'one reviewed transaction',
    ...entry,
  };
  const sourceTexts = {
    [sampleEntry.source]: source,
    ...extraSources,
  };
  const cliFiles = [sampleEntry.source, ...supportFiles];
  for (const file of supportFiles) sourceTexts[file] ??= '';
  const scripts = {
    'cli:sample': 'node dist/src/cli/sample.js',
    'db:seed': 'node dist/src/seed-database.js',
    'db:init': 'npm run db:seed',
    ...packageScripts,
  };
  return {
    manifest: {
      entries: [sampleEntry],
      supportFiles,
      seedEntrypoint,
    },
    packageJson: { scripts },
    cliFiles,
    sourceTexts,
    nonCliFiles: ['src/seed-database.ts'],
  };
}

test('actual manifest covers all operational CLI sources and package aliases', async () => {
  const result = await checkCliSafetyManifest();
  assert.deepEqual(result.errors, []);
  assert.equal(result.commandCount, 19);
  assert.equal(result.sourceCount, 27);
});

test('every command has a positive version so resume contracts can be invalidated deliberately', () => {
  const errors = inspectCliSafetyManifest(fixture({ entry: { commandVersion: 0 } }));
  assert.ok(errors.includes('invalid command version: sample'));
});

test('AST call collector ignores imports, comments and string lookalikes, but resolves aliases', () => {
  const calls = collectCliCallNames(`
    import { resolveCliInvocation as resolve } from './safety';
    // runCliCommandWithAudit();
    const note = 'createCliPrismaClient()';
    resolve({});
  `);
  assert.deepEqual([...calls], ['resolveCliInvocation']);
});

test('entrypoint must call shared safeguards, budget client and operator audit itself', () => {
  const errors = inspectCliSafetyManifest(fixture({
    source: `
      import { resolveCliInvocation } from './safety/cli-invocation';
      import { cliBudgetFor } from './safety/cli-command-manifest';
      import { createCliPrismaClient } from './safety/cli-database';
      import { runCliCommandWithAudit } from './safety/cli-operator-audit';
      // resolveCliInvocation(); createCliPrismaClient(); runCliCommandWithAudit();
    `,
  }));
  assert.ok(errors.includes('shared invocation guard is not called by src/cli/sample.ts'));
  assert.ok(errors.includes('bounded CLI database client is not used by src/cli/sample.ts'));
  assert.ok(errors.includes('manifest database budget is not loaded by src/cli/sample.ts'));
  assert.ok(errors.includes('operator audit call-site is not adopted by sample'));
});

test('shared support code cannot falsely satisfy a command-level operator audit', () => {
  const errors = inspectCliSafetyManifest(fixture({
    source: safeSource.replace('return runCliCommandWithAudit({});', 'return Promise.resolve();'),
    supportFiles: ['src/cli/support.ts'],
    extraSources: { 'src/cli/support.ts': 'export const audit = () => runCliCommandWithAudit({});' },
  }));
  assert.ok(errors.includes('operator audit call-site is not adopted by sample'));
});

test('shared checkpoint callers must wire claim, atomic chunks and terminal operations in the command entrypoint', () => {
  const checkpointSource = `
    import { resolveCliInvocation } from './safety/cli-invocation';
    import { cliBudgetFor } from './safety/cli-command-manifest';
    import { createCliPrismaClient } from './safety/cli-database';
    import { claimCliOperation, commitCliOperationCheckpoint, completeCliOperation, failCliOperation } from './safety/cli-operation-checkpoints';
    export async function apply() {
      resolveCliInvocation({});
      cliBudgetFor('sample');
      const client = createCliPrismaClient({});
      await claimCliOperation(client, {});
      await commitCliOperationCheckpoint(client, {}, async () => ({}));
      await completeCliOperation(client, {}, async () => ({}));
      await failCliOperation(client, {}, 'FAILED');
    }
  `;
  const packageScripts = { 'db:init': 'node dist/src/seed-database.js' };
  assert.deepEqual(inspectCliSafetyManifest(fixture({ source: checkpointSource, packageScripts })), []);

  const missingTerminal = inspectCliSafetyManifest(fixture({
    source: checkpointSource.replace("await completeCliOperation(client, {}, async () => ({}));", ''),
    packageScripts,
  }));
  assert.ok(missingTerminal.includes('checkpoint lifecycle completeCliOperation is not adopted by sample'));
});

test('database commands require a manifest budget and target guard classification is enforced', () => {
  const missingBudget = inspectCliSafetyManifest(fixture({ entry: { budget: undefined } }));
  assert.ok(missingBudget.includes('database entrypoint has no bounded execution budget: sample'));

  const sharedTarget = inspectCliSafetyManifest(fixture({
    entry: { safety: 'shared-target', operations: { report: 'read-only' }, mode: 'read-only' },
    source: 'export function main() { return Promise.resolve(); }',
  }));
  assert.ok(sharedTarget.some((error) => error.includes('bounded CLI database client')));
  assert.ok(sharedTarget.includes('manifest database budget is not loaded by src/cli/sample.ts'));
  assert.ok(sharedTarget.includes('shared target fingerprint guard is not called by src/cli/sample.ts'));
});

test('E2E actor entrypoint requires a called attestation gate and explicit API pins', () => {
  const errors = inspectCliSafetyManifest(fixture({
    entry: {
      mode: 'test-only',
      operations: { provision: 'test-only' },
      safety: 'isolated-e2e-target',
    },
    source: `
      import { readE2ETargetAttestation } from '../common/database/e2e-target-attestation';
      // readE2ETargetAttestation();
      export function main() { return Promise.resolve(); }
    `,
  }));
  assert.ok(errors.includes('isolated E2E target attestation is not called before provisioning by src/cli/sample.ts'));
  assert.ok(errors.includes('isolated E2E target pin comparison is missing from src/cli/sample.ts'));
});

test('bootstrap seed classification and operational package aliases remain explicit', () => {
  const errors = inspectCliSafetyManifest(fixture({
    packageScripts: { 'cli:sample': 'node dist/src/cli/unclassified.js' },
    seedEntrypoint: { source: 'src/seed-database.ts', mode: 'guarded-write', packageScripts: ['db:seed', 'db:init'] },
  }));
  assert.ok(errors.includes('seed entrypoint must be registered as src/seed-database.ts bootstrap'));
  assert.ok(errors.includes('package script cli:sample maps to src/cli/sample.ts, not src/cli/unclassified.ts'));
});

test('runtime caller surface accepts the ops wrapper and attested runner, rejects old production invocations', () => {
  const manifest = {
    entries: [
      { command: 'sample', source: 'src/cli/sample.ts', safety: 'shared-invocation' },
      { command: 'ensure-e2e-actors', source: 'src/cli/ensure-e2e-actors.ts', safety: 'isolated-e2e-target' },
      { command: 'worker-health', source: 'src/cli/worker-health.ts', safety: 'health-only' },
      {
        command: 'classify-service-form-patterns',
        source: 'src/cli/classify-service-form-patterns.ts',
        safety: 'shared-target',
        packageScripts: ['service-forms:patterns:audit'],
      },
    ],
  };
  const runCliScript = `case "$name" in\n  sample|classify-service-form-patterns)\n    ;;\n  ensure-e2e-actors)\n    exit 2\n  worker-health)\n    exit 2\n`;
  const dockerfile = `FROM runtime-base AS operator\nRUN rm -f /usr/app/dist/src/cli/ensure-e2e-actors.*\nFROM runtime-base AS runtime\n`;
  const workflow = `
      - name: Attest the disposable E2E target before any setup mutation
      - name: Ensure actors from the attested test runner (opt-in)
        env:
          E2E_DATABASE_TUNNEL_ATTESTED: true
        run: printf '%s' "$actors" | node ../backend/dist/src/cli/ensure-e2e-actors.js --stdin
      - name: Run inventory and print aggregate counts only
        env:
          CLI_ENVIRONMENT: \${{ inputs.e2e_database_environment }}
          DEPLOYMENT_ENV: \${{ inputs.e2e_database_environment }}
        run: npm run service-forms:patterns:audit -- --output "$report"
      - run: npx playwright install --with-deps chromium
`;
  const safe = inspectCliRuntimeSurface({
    manifest,
    runCliScript,
    dockerfile,
    workflow,
    docs: {
      'ops/run-cli.md': [
        'OPS_TARGET_ENVIRONMENT=staging ./ops/run-cli.sh classify-service-form-patterns',
        'docker exec "$WORKER" node dist/src/cli/worker-health.js',
      ].join('\n'),
    },
  });
  assert.deepEqual(safe, []);

  const unsafe = inspectCliRuntimeSurface({
    manifest,
    runCliScript,
    dockerfile,
    workflow: workflow.replace('node ../backend/dist/src/cli/ensure-e2e-actors.js --stdin', 'docker exec api node dist/src/cli/ensure-e2e-actors.js'),
    docs: {
      'ops/runbook/old.md': 'docker exec api node dist/src/cli/sample.js --apply',
      'docs/backend/implementation/inventory.md': 'npm run service-forms:patterns:audit -- --output report.json',
    },
  });
  assert.ok(unsafe.some((error) => error.includes('docker exec in the deployed runtime')));
  assert.ok(unsafe.some((error) => error.includes('directly invokes dist/src/cli/sample.js')));
  assert.ok(unsafe.some((error) => error.includes('operational CLI package alias service-forms:patterns:audit')));

  const unboundWorkflow = workflow
    .replace('          CLI_ENVIRONMENT: ${{ inputs.e2e_database_environment }}\n', '')
    .replace('          DEPLOYMENT_ENV: ${{ inputs.e2e_database_environment }}\n', '');
  const unbound = inspectCliRuntimeSurface({ manifest, runCliScript, dockerfile, workflow: unboundWorkflow });
  assert.ok(unbound.includes('runner inventory must receive an explicit CLI_ENVIRONMENT input: classify-service-form-patterns'));
  assert.ok(unbound.includes('runner inventory must match its declared DEPLOYMENT_ENV: classify-service-form-patterns'));

  const unclassifiedWorkflow = workflow.replace(
    'node ../backend/dist/src/cli/ensure-e2e-actors.js --stdin',
    'node ../backend/dist/src/cli/unclassified.js',
  );
  const unclassified = inspectCliRuntimeSurface({ manifest, runCliScript, dockerfile, workflow: unclassifiedWorkflow });
  assert.ok(unclassified.includes('workflow directly invokes unclassified CLI: unclassified'));
});
