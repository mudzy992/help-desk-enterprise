#!/usr/bin/env node
/* global console */
import { readFileSync } from 'node:fs';
import { readFile, readdir } from 'node:fs/promises';
import path from 'node:path';
import process from 'node:process';
import { runInNewContext } from 'node:vm';
import ts from 'typescript';
import { fileURLToPath, pathToFileURL } from 'node:url';

const backendRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

export function loadCliSafetyManifest(sourcePath = path.join(backendRoot, 'src/cli/safety/cli-command-manifest.ts')) {
  const source = readFileSync(sourcePath, 'utf8');
  const javascript = ts.transpileModule(source, {
    compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 },
  }).outputText;
  const sandbox = { exports: {} };
  runInNewContext(javascript, sandbox, { timeout: 1_000 });
  return sandbox.exports.cliCommandManifest;
}

async function walk(directory) {
  const result = [];
  for (const entry of await readdir(directory, { withFileTypes: true })) {
    const absolute = path.join(directory, entry.name);
    if (entry.isDirectory()) result.push(...await walk(absolute));
    else if (entry.isFile() && entry.name.endsWith('.ts') && !entry.name.endsWith('.spec.ts')) result.push(absolute);
  }
  return result;
}

const validModes = new Set(['guarded-write', 'mixed', 'read-only', 'test-only', 'health', 'bootstrap']);
const validOperationModes = new Set(['guarded-write', 'read-only', 'transient-write', 'artifact-output', 'test-only', 'health']);
const validSafety = new Set(['shared-invocation', 'shared-target', 'isolated-e2e-target', 'health-only']);
const budgetFields = [
  'maxStatements', 'maxRowsPerChunk', 'statementTimeoutMs', 'lockTimeoutMs',
  'idleInTransactionTimeoutMs', 'transactionTimeoutMs', 'maxRuntimeMs',
];

/** Return direct call-site identifiers, resolving ordinary named-import aliases. */
export function collectCliCallNames(sourceText, fileName = 'cli.ts') {
  const sourceFile = ts.createSourceFile(fileName, sourceText, ts.ScriptTarget.Latest, true, ts.ScriptKind.TS);
  const importedNames = new Map();
  for (const statement of sourceFile.statements) {
    if (!ts.isImportDeclaration(statement) || statement.importClause?.namedBindings === undefined) continue;
    const bindings = statement.importClause.namedBindings;
    if (!ts.isNamedImports(bindings)) continue;
    for (const element of bindings.elements) {
      importedNames.set(element.name.text, element.propertyName?.text ?? element.name.text);
    }
  }

  const calls = new Set();
  const visit = (node) => {
    if (ts.isCallExpression(node)) {
      if (ts.isIdentifier(node.expression)) {
        calls.add(importedNames.get(node.expression.text) ?? node.expression.text);
      } else if (ts.isPropertyAccessExpression(node.expression)) {
        calls.add(node.expression.name.text);
      }
    }
    ts.forEachChild(node, visit);
  };
  visit(sourceFile);
  return calls;
}

export function inspectCliSafetyManifest({ manifest, packageJson, cliFiles, sourceTexts = {}, nonCliFiles = [] }) {
  const errors = [];
  const entries = Array.isArray(manifest?.entries) ? manifest.entries : [];
  const sources = new Map();
  const commands = new Set();
  const aliases = new Map();
  const normalizedCliFiles = new Set(cliFiles);
  const allSourceTexts = { ...sourceTexts };

  for (const entry of entries) {
    if (!entry || typeof entry.command !== 'string' || typeof entry.source !== 'string') {
      errors.push('manifest entry needs command and source');
      continue;
    }
    if (commands.has(entry.command)) errors.push(`duplicate command id: ${entry.command}`);
    commands.add(entry.command);
    if (!Number.isSafeInteger(entry.commandVersion) || entry.commandVersion < 1) {
      errors.push(`invalid command version: ${entry.command}`);
    }
    if (sources.has(entry.source)) errors.push(`source is mapped more than once: ${entry.source}`);
    sources.set(entry.source, entry.command);
    if (!normalizedCliFiles.has(entry.source)) errors.push(`entrypoint does not exist: ${entry.source}`);
    if (!validModes.has(entry.mode)) errors.push(`unclassified side-effect mode: ${entry.command}`);
    if (!validSafety.has(entry.safety)) errors.push(`missing safety adoption classification: ${entry.command}`);
    if (!entry.operations || typeof entry.operations !== 'object' || Object.keys(entry.operations).length === 0) {
      errors.push(`entrypoint has no operation-level side-effect map: ${entry.command}`);
    } else {
      for (const [operation, mode] of Object.entries(entry.operations)) {
        if (!/^[a-z][a-zA-Z0-9]*$/u.test(operation)) errors.push(`invalid operation label: ${entry.command}:${operation}`);
        if (!validOperationModes.has(mode)) errors.push(`unclassified operation mode: ${entry.command}:${operation}`);
      }
    }
    if (entry.database && !entry.budget) errors.push(`database entrypoint has no bounded execution budget: ${entry.command}`);
    if (entry.budget) {
      for (const field of budgetFields) {
        const value = entry.budget[field];
        if (!Number.isSafeInteger(value) || value < 1) errors.push(`invalid budget ${field}: ${entry.command}`);
      }
      if (entry.budget.transactionTimeoutMs > entry.budget.maxRuntimeMs) {
        errors.push(`transaction budget exceeds invocation budget: ${entry.command}`);
      }
    }
    for (const script of entry.packageScripts ?? []) {
      if (aliases.has(script)) errors.push(`package script is mapped more than once: ${script}`);
      aliases.set(script, entry.source);
    }
  }

  for (const source of manifest?.supportFiles ?? []) {
    if (sources.has(source)) errors.push(`entrypoint is also marked support: ${source}`);
    sources.set(source, '<support>');
    if (!normalizedCliFiles.has(source)) errors.push(`support file does not exist: ${source}`);
  }

  for (const file of normalizedCliFiles) {
    if (!sources.has(file)) errors.push(`unclassified CLI source file: ${file}`);
  }
  for (const file of sources.keys()) {
    if (!normalizedCliFiles.has(file)) errors.push(`manifest source is not in src/cli: ${file}`);
  }

  for (const entry of entries) {
    const text = allSourceTexts[entry.source] ?? '';
    const calls = collectCliCallNames(text, entry.source);
    if (entry.safety === 'shared-invocation' && !calls.has('resolveCliInvocation')) {
      errors.push(`shared invocation guard is not called by ${entry.source}`);
    }
    if (entry.safety === 'shared-target' && !['resolveCliTarget', 'resolveCliInvocation'].some((name) => calls.has(name))) {
      errors.push(`shared target fingerprint guard is not called by ${entry.source}`);
    }
    if (entry.safety === 'isolated-e2e-target') {
      if (!calls.has('readE2ETargetAttestation') || !calls.has('validateE2EActorTarget')) {
        errors.push(`isolated E2E target attestation is not called before provisioning by ${entry.source}`);
      }
      if (!text.includes('E2E_EXPECTED_TARGET_ID') || !text.includes('E2E_EXPECTED_TARGET_FINGERPRINT')) {
        errors.push(`isolated E2E target pin comparison is missing from ${entry.source}`);
      }
    }
    if (entry.database) {
      if (!calls.has('createCliPrismaClient')) errors.push(`bounded CLI database client is not used by ${entry.source}`);
      if (!calls.has('cliBudgetFor')) errors.push(`manifest database budget is not loaded by ${entry.source}`);
    }
    const needsWriteApproval = Object.values(entry.operations ?? {}).includes('guarded-write');
    const usesCheckpointStore = calls.has('claimCliOperation');
    const hasOperatorAudit = [
      'runCliCommandWithAudit',
      'recordCliCommandAudit',
      'appendCliCommandAudit',
      'claimCliOperation',
    ].some((name) => calls.has(name));
    if (needsWriteApproval && !hasOperatorAudit) {
      errors.push(`operator audit call-site is not adopted by ${entry.command}`);
    }
    if (needsWriteApproval && usesCheckpointStore) {
      for (const name of ['commitCliOperationCheckpoint', 'completeCliOperation', 'failCliOperation']) {
        if (!calls.has(name)) errors.push(`checkpoint lifecycle ${name} is not adopted by ${entry.command}`);
      }
    }
  }

  const seed = manifest?.seedEntrypoint;
  if (!seed || seed.source !== 'src/seed-database.ts' || seed.mode !== 'bootstrap') {
    errors.push('seed entrypoint must be registered as src/seed-database.ts bootstrap');
  } else {
    if (!nonCliFiles.includes(seed.source)) errors.push(`bootstrap source does not exist: ${seed.source}`);
    for (const script of seed.packageScripts ?? []) {
      if (aliases.has(script)) errors.push(`package script is mapped more than once: ${script}`);
      aliases.set(script, seed.source);
    }
  }

  const scripts = packageJson?.scripts ?? {};
  for (const [name, commandLine] of Object.entries(scripts)) {
    const match = /(?:^|\s)dist\/src\/cli\/([a-z0-9-]+)\.js(?:\s|$)/iu.exec(commandLine);
    if (!match) continue;
    const source = `src/cli/${match[1]}.ts`;
    if (!aliases.has(name)) errors.push(`unclassified package script ${name} -> ${source}`);
    else if (aliases.get(name) !== source) errors.push(`package script ${name} maps to ${aliases.get(name)}, not ${source}`);
  }
  for (const [name, source] of aliases) {
    if (!(name in scripts)) errors.push(`manifest package script is missing: ${name}`);
    else if (!String(scripts[name]).includes(`dist/${source.replace(/\.ts$/u, '.js')}`)) {
      errors.push(`package script ${name} no longer targets ${source}`);
    }
  }

  for (const name of seed?.packageScripts ?? []) {
    if (!(name in scripts)) errors.push(`bootstrap package script is missing: ${name}`);
    else if (!String(scripts[name]).includes('dist/src/seed-database.js')) {
      errors.push(`bootstrap package script ${name} no longer targets seed-database.ts`);
    }
  }

  return errors;
}

async function walkDocs(directory) {
  const result = [];
  for (const entry of await readdir(directory, { withFileTypes: true })) {
    const absolute = path.join(directory, entry.name);
    if (entry.isDirectory()) result.push(...await walkDocs(absolute));
    else if (entry.isFile() && /\.(?:md|sh|ts)$/iu.test(entry.name)) result.push(absolute);
  }
  return result;
}

export function inspectCliRuntimeSurface({ manifest, runCliScript, dockerfile, workflow, docs = {} }) {
  const errors = [];
  const entries = Array.isArray(manifest?.entries) ? manifest.entries : [];
  const byCommand = new Map(entries.map((entry) => [entry.command, entry]));
  const operationalAliases = new Set(entries.flatMap((entry) => entry.packageScripts ?? []));
  const allowedMatch = /^case "\$name" in\n\s*([^\n]+)/mu.exec(runCliScript);
  if (allowedMatch === null) {
    errors.push('ops/run-cli.sh has no explicit command allowlist');
  }
  const allowed = new Set((allowedMatch?.[1] ?? '').replace(/\)\s*$/u, '').split('|').map((name) => name.trim()).filter(Boolean));
  for (const entry of entries) {
    if (entry.safety === 'health-only' || entry.safety === 'isolated-e2e-target') continue;
    if (!allowed.has(entry.command)) errors.push(`operator wrapper does not allow manifest command: ${entry.command}`);
  }
  if (allowed.has('ensure-e2e-actors')) errors.push('ensure-e2e-actors must not be allowed by the operator wrapper');
  if (!/RUN rm -f \/usr\/app\/dist\/src\/cli\/ensure-e2e-actors\.\*/u.test(dockerfile)) {
    errors.push('operator Docker target does not remove the test-only E2E actor CLI');
  }
  if (!/^FROM runtime-base AS runtime$/mu.test(dockerfile)) {
    errors.push('production runtime must be a distinct image stage from the operator target');
  }

  for (const [file, text] of Object.entries(docs)) {
    for (const match of text.matchAll(/\bnode\s+(?:[^\s]*\/)?dist\/src\/cli\/([a-z0-9-]+)\.js/giu)) {
      const command = match[1];
      if (command !== 'worker-health') {
        errors.push(`${file} directly invokes dist/src/cli/${command}.js; use ops/run-cli.sh instead`);
      }
    }
    for (const match of text.matchAll(/\bnpm\s+run\s+([a-z0-9][a-z0-9:_-]*)/giu)) {
      const alias = match[1];
      if (!operationalAliases.has(alias)) continue;
      errors.push(`${file} invokes operational CLI package alias ${alias}; use ops/run-cli.sh instead`);
    }
  }

  const workflowCommands = new Set();
  for (const match of workflow.matchAll(/\bdist\/src\/cli\/([a-z0-9-]+)\.js/giu)) {
    const sourceName = match[1];
    const entry = entries.find((candidate) => path.basename(candidate.source, '.ts') === sourceName);
    if (entry === undefined) errors.push(`workflow directly invokes unclassified CLI: ${sourceName}`);
    else workflowCommands.add(entry.command);
  }
  for (const match of workflow.matchAll(/\bnpm\s+run\s+([a-z0-9:_-]+)/giu)) {
    const scriptName = match[1];
    const entry = entries.find((candidate) => (candidate.packageScripts ?? []).includes(scriptName));
    if (entry !== undefined) workflowCommands.add(entry.command);
  }
  const runnerInventoryCommands = new Set(['classify-service-form-patterns', 'settings-secret-inventory']);
  const runnerInventoryStepNames = new Map([
    ['classify-service-form-patterns', 'Run inventory and print aggregate counts only'],
    ['settings-secret-inventory', 'Inventory, and repair only when asked'],
  ]);
  const workflowStep = (name) => {
    const start = workflow.indexOf(`- name: ${name}`);
    if (start < 0) return '';
    const next = workflow.indexOf('\n      - ', start + name.length + 8);
    return workflow.slice(start, next < 0 ? undefined : next);
  };
  for (const command of workflowCommands) {
    const entry = byCommand.get(command);
    if (entry?.safety !== 'isolated-e2e-target' && !runnerInventoryCommands.has(command)) {
      errors.push(`workflow direct CLI caller is not classified as test-only or explicit inventory: ${command}`);
    }
    if (runnerInventoryCommands.has(command)) {
      const step = workflowStep(runnerInventoryStepNames.get(command));
      if (!step.includes('CLI_ENVIRONMENT: ${{ inputs.e2e_database_environment }}')) {
        errors.push(`runner inventory must receive an explicit CLI_ENVIRONMENT input: ${command}`);
      }
      if (!step.includes('DEPLOYMENT_ENV: ${{ inputs.e2e_database_environment }}')) {
        errors.push(`runner inventory must match its declared DEPLOYMENT_ENV: ${command}`);
      }
      if (command === 'settings-secret-inventory') {
        if (!step.includes('CLI_OPERATOR: ${{ inputs.settings_secret_inventory_operator }}')) {
          errors.push('settings secret repair must use the explicitly selected operator identity');
        }
        if (!step.includes('TARGET_CONFIRMATION: ${{ inputs.settings_secret_inventory_target_confirmation }}')) {
          errors.push('settings secret repair must require the typed target confirmation input');
        }
        if (!step.includes('--confirm "$TARGET_CONFIRMATION"')) {
          errors.push('settings secret repair must pass the reviewed target confirmation to the CLI');
        }
      }
    }
  }
  const attestation = workflow.indexOf('name: Attest the disposable E2E target before any setup mutation');
  const actorProvision = workflow.indexOf('name: Ensure actors from the attested test runner (opt-in)');
  if (attestation < 0 || actorProvision < 0 || actorProvision < attestation) {
    errors.push('E2E actor provisioning must run after positive API target attestation');
  }
  const actorStep = actorProvision < 0 ? '' : workflow.slice(actorProvision, workflow.indexOf('      - run: npx playwright install', actorProvision));
  if (!actorStep.includes('node ../backend/dist/src/cli/ensure-e2e-actors.js --stdin')) {
    errors.push('E2E actor CLI must run on the runner with password JSON on stdin');
  }
  if (/docker\s+exec[^\n]*ensure-e2e-actors/u.test(workflow)) {
    errors.push('E2E actor provisioning may not use docker exec in the deployed runtime');
  }
  if (!actorStep.includes('E2E_DATABASE_TUNNEL_ATTESTED')) {
    errors.push('runner actor provisioning must receive the verified SSH tunnel marker');
  }
  return errors;
}

export async function checkCliSafetyManifest(options = {}) {
  const root = options.backendRoot ?? backendRoot;
  const manifest = options.manifest ?? loadCliSafetyManifest(path.join(root, 'src/cli/safety/cli-command-manifest.ts'));
  const [packageText, absoluteCliFiles, seedText] = await Promise.all([
    readFile(path.join(root, 'package.json'), 'utf8'),
    walk(path.join(root, 'src/cli')),
    readFile(path.join(root, 'src/seed-database.ts'), 'utf8'),
  ]);
  const packageJson = options.packageJson ?? JSON.parse(packageText);
  const cliFiles = options.cliFiles ?? absoluteCliFiles.map((file) => path.relative(root, file).split(path.sep).join('/'));
  const sourceTexts = options.sourceTexts ?? Object.fromEntries(await Promise.all(
    absoluteCliFiles.map(async (file) => [
      path.relative(root, file).split(path.sep).join('/'),
      await readFile(file, 'utf8'),
    ]),
  ));
  const nonCliFiles = options.nonCliFiles ?? ['src/seed-database.ts'];
  const errors = inspectCliSafetyManifest({ manifest, packageJson, cliFiles, sourceTexts, nonCliFiles, seedText });
  if (options.runtimeSurface !== false) {
    const repoRoot = path.resolve(root, '..');
    // Archived audit ledgers (including REVIEW_ANALIZA.md) and root changelogs retain historical command evidence; scan actionable operator and implementation guidance only.
    const docRoots = [
      'ops', 'docs/ops', 'docs/user-guide',
      'docs/plans', 'docs/backend/implementation',
      'e2e/install-wizard', 'e2e/tests', '.cursor/docs', '.cursor/plans',
    ];
    const docPaths = (await Promise.all(docRoots.map((directory) => walkDocs(path.join(repoRoot, directory))))).flat();
    docPaths.push(
      path.join(repoRoot, 'ops/DR.md'),
      path.join(repoRoot, 'ops/COOLIFY.md'),
      path.join(repoRoot, 'ops/run-cli.md'),
      path.join(repoRoot, 'e2e/README.md'),
      path.join(repoRoot, '.env.example'),
    );
    const [runCliScript, dockerfile, workflow, docsEntries] = await Promise.all([
      readFile(path.join(repoRoot, 'ops/run-cli.sh'), 'utf8'),
      readFile(path.join(root, 'Dockerfile'), 'utf8'),
      readFile(path.join(repoRoot, '.github/workflows/ci.yml'), 'utf8'),
      Promise.all([...new Set(docPaths)].map(async (file) => [path.relative(repoRoot, file).split(path.sep).join('/'), await readFile(file, 'utf8')])) ,
    ]);
    const runtimeDocs = {
      ...Object.fromEntries(docsEntries),
      ...Object.fromEntries(Object.entries(sourceTexts).map(([file, text]) => [`backend/${file}`, text])),
    };
    errors.push(...inspectCliRuntimeSurface({ manifest, runCliScript, dockerfile, workflow, docs: runtimeDocs }));
  }
  return { errors, commandCount: manifest.entries.length, sourceCount: cliFiles.length };
}

async function main() {
  const result = await checkCliSafetyManifest();
  if (result.errors.length > 0) {
    console.error('CLI safety manifest: PROBLEM');
    for (const error of result.errors) console.error(`  - ${error}`);
    process.exit(1);
  }
  console.log(`✓ CLI safety manifest: ${result.commandCount} commands, ${result.sourceCount} classified source files`);
}

if (process.argv[1] !== undefined && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main().catch((error) => {
    console.error(`CLI safety manifest: PROBLEM — ${error.message}`);
    process.exit(1);
  });
}
