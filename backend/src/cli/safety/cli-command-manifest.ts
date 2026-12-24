export type CliExecutionBudget = Readonly<{
  /** Maximum SQL statements for one invocation; transaction controls are excluded. */
  readonly maxStatements: number;
  /** Largest explicit keyset/page/chunk declared by the command. */
  readonly maxRowsPerChunk: number;
  readonly statementTimeoutMs: number;
  readonly lockTimeoutMs: number;
  readonly idleInTransactionTimeoutMs: number;
  readonly transactionTimeoutMs: number;
  /** Wall-clock ceiling checked before each query and at audited completion. */
  readonly maxRuntimeMs: number;
}>;

export type CliOperationMode =
  | 'guarded-write'
  | 'read-only'
  | 'transient-write'
  | 'artifact-output'
  | 'test-only'
  | 'health';

export type CliManifestEntry = Readonly<{
  /** Increment only when this command's execution/input contract changes. */
  readonly commandVersion: number;
  readonly command: string;
  readonly source: string;
  readonly mode: 'guarded-write' | 'mixed' | 'read-only' | 'test-only' | 'health';
  readonly database: boolean;
  readonly packageScripts: readonly string[];
  readonly budget?: CliExecutionBudget;
  /** Invocation-level modes (subcommands where present); names are stable labels, not argv text. */
  readonly operations: Readonly<Record<string, CliOperationMode>>;
  /** Static adoption contract verified by check-cli-safety-manifest.mjs. */
  readonly safety: 'shared-invocation' | 'shared-target' | 'isolated-e2e-target' | 'health-only';
  /** Actual domain boundary; do not replace with a blanket outer transaction. */
  readonly boundary: string;
}>;

const short: CliExecutionBudget = Object.freeze({
  maxStatements: 250,
  maxRowsPerChunk: 200,
  statementTimeoutMs: 30_000,
  lockTimeoutMs: 2_000,
  idleInTransactionTimeoutMs: 10_000,
  transactionTimeoutMs: 30_000,
  maxRuntimeMs: 300_000,
});

const batch: CliExecutionBudget = Object.freeze({
  maxStatements: 10_000,
  maxRowsPerChunk: 1_000,
  statementTimeoutMs: 30_000,
  lockTimeoutMs: 2_000,
  idleInTransactionTimeoutMs: 10_000,
  transactionTimeoutMs: 60_000,
  maxRuntimeMs: 900_000,
});

export const cliCommandManifest = Object.freeze({
  version: 1,
  entries: Object.freeze<CliManifestEntry[]>([
    {
      commandVersion: 1,
      command: 'apply-settings', source: 'src/cli/apply-settings.ts', mode: 'guarded-write', database: true,
      packageScripts: ['cli:apply-settings'], budget: short,
      operations: { validate: 'read-only', apply: 'guarded-write' }, safety: 'shared-invocation',
      boundary: 'Validate at most 200 settings first; one persistSettingValues transaction owns all rows and change-log entries.',
    },
    {
      commandVersion: 1,
      command: 'assets-directory-sync', source: 'src/cli/assets-directory-sync.ts', mode: 'mixed', database: true,
      packageScripts: [], budget: batch,
      operations: { preview: 'read-only', apply: 'guarded-write' }, safety: 'shared-invocation',
      boundary: 'LDAP, Redis and domain sync service have independent effects; preserve service checkpoint/backoff semantics and do not add an outer transaction.',
    },
    {
      commandVersion: 1,
      command: 'assets-import', source: 'src/cli/assets-import.ts', mode: 'mixed', database: true,
      packageScripts: [], budget: { ...batch, maxRowsPerChunk: 200, transactionTimeoutMs: 180_000 },
      operations: { preview: 'transient-write', apply: 'guarded-write' }, safety: 'shared-invocation',
      boundary: 'Preview creates and discards a TTL-bounded PREVIEW job; apply remains owned by AssetImportService (all-or-nothing transaction or checkpointed 200-row chunks).',
    },
    {
      commandVersion: 1,
      command: 'assets-seed-demo', source: 'src/cli/assets-seed-demo.ts', mode: 'guarded-write', database: true,
      packageScripts: [], budget: short,
      operations: { plan: 'read-only', seed: 'guarded-write', remove: 'guarded-write' }, safety: 'shared-invocation',
      boundary: 'W1.5 reference implementation: fail-closed started audit; removal and completed audit share one transaction; seed is resumable only by review/removal and leaves started on partial failure.',
    },
    {
      commandVersion: 1,
      command: 'change-log-integrity', source: 'src/cli/change-log-integrity.ts', mode: 'mixed', database: true,
      packageScripts: [], budget: batch,
      operations: { verify: 'read-only', trace: 'read-only', checkpoint: 'guarded-write' }, safety: 'shared-invocation',
      boundary: 'Verify/trace are read-only; checkpoint scans in 1,000-row keyset pages and publishes one ChangeLogCheckpoint after the scan.',
    },
    {
      commandVersion: 1,
      command: 'change-log-retention', source: 'src/cli/change-log-retention.ts', mode: 'mixed', database: true,
      packageScripts: ['cli:change-log-retention'], budget: { ...batch, maxRowsPerChunk: 500 },
      operations: { preview: 'read-only', storage: 'read-only', seal: 'guarded-write', purge: 'guarded-write' }, safety: 'shared-invocation',
      boundary: 'Preview/storage are read-only; seal/purge each process at most the domain maximum 500 rows and retain maintenance-session/checkpoint guards.',
    },
    {
      commandVersion: 1,
      command: 'classify-service-form-patterns', source: 'src/cli/classify-service-form-patterns.ts', mode: 'read-only', database: true,
      packageScripts: ['service-forms:patterns:audit'], budget: batch,
      operations: { report: 'artifact-output' }, safety: 'shared-target',
      boundary: 'Read-only keyset pages of 200 FormVersion rows; optional report file is created exclusively with mode 0600.',
    },
    {
      commandVersion: 1,
      command: 'config-package', source: 'src/cli/config-package.ts', mode: 'mixed', database: true,
      packageScripts: [], budget: batch,
      operations: { export: 'artifact-output', importPreview: 'read-only', import: 'guarded-write' }, safety: 'shared-invocation',
      boundary: 'Export reads through the domain service and never overwrites a file; import creates a DRAFT via the domain service after dry-run and operator approval.',
    },
    {
      commandVersion: 2,
      command: 'config-version-snapshots', source: 'src/cli/config-version-snapshots.ts', mode: 'mixed', database: true,
      packageScripts: ['cli:config-version-snapshots'], budget: batch,
      operations: { verify: 'read-only', backfillPreview: 'read-only', backfill: 'guarded-write' }, safety: 'shared-invocation',
      boundary: 'Verify is read-only; apply backfill resumes by version keyset with bounded state manifests, row-content CAS, and atomic domain hash/checkpoint-event/audit chunks; stored hashes are never overwritten.',
    },
    {
      commandVersion: 1,
      command: 'ensure-e2e-actors', source: 'src/cli/ensure-e2e-actors.ts', mode: 'test-only', database: true,
      packageScripts: ['cli:ensure-e2e-actors'], budget: short,
      operations: { provision: 'test-only' }, safety: 'isolated-e2e-target',
      boundary: 'At most three disposable actors; require an attested non-production E2E target before client construction; executable and alias are removed from the production runtime image.',
    },
    {
      commandVersion: 1,
      command: 'install-rerun', source: 'src/cli/install-rerun.ts', mode: 'guarded-write', database: true,
      packageScripts: ['cli:install-rerun'], budget: short,
      operations: { plan: 'read-only', apply: 'guarded-write' }, safety: 'shared-invocation',
      boundary: 'INSTALL_ALLOW_RERUN remains mandatory; fixed setting-key plan is committed by one persistSettingValues transaction.',
    },
    {
      commandVersion: 1,
      command: 'privacy-replay', source: 'src/cli/privacy-replay.ts', mode: 'mixed', database: true,
      packageScripts: [], budget: batch,
      operations: { replayPreview: 'read-only', replay: 'guarded-write', exportLedger: 'guarded-write' }, safety: 'shared-invocation',
      boundary: 'Ledger MAC is verified; each anonymization is domain-transactional; ledger append is a separate file effect and is audited before it begins.',
    },
    {
      commandVersion: 1,
      command: 'replay-privileged-audit', source: 'src/cli/replay-privileged-audit.ts', mode: 'mixed', database: true,
      packageScripts: [], budget: { ...short, maxRowsPerChunk: 100, maxStatements: 250 },
      operations: { preview: 'read-only', replay: 'guarded-write' }, safety: 'shared-invocation',
      boundary: 'Preview is read-only; replay only the four fixed audit.privileged metadata-schema dead-letter signatures in oldest-first batches of at most 100, through TransactionalOutboxService.replayDeadLetter with actor/reason audit; never reads payload.',
    },
    {
      commandVersion: 1,
      command: 'rekey-asset-licenses', source: 'src/cli/rekey-asset-licenses.ts', mode: 'guarded-write', database: true,
      packageScripts: ['cli:rekey-asset-licenses'], budget: batch,
      operations: { preview: 'read-only', apply: 'guarded-write' }, safety: 'shared-invocation',
      boundary: 'Idempotent 1,000-row keyset scan; compare-and-set and domain audit share a per-row transaction; a partial run is safely repeatable.',
    },
    {
      commandVersion: 1,
      command: 'report-role-assignment-anomalies', source: 'src/cli/report-role-assignment-anomalies.ts', mode: 'read-only', database: true,
      packageScripts: ['authz:assignments:report'], budget: batch,
      operations: { report: 'artifact-output' }, safety: 'shared-target',
      boundary: 'Read-only keyset pages of 1,000 assignments; report is created exclusively with mode 0600.',
    },
    {
      commandVersion: 1,
      command: 'reset-mfa', source: 'src/cli/reset-mfa.ts', mode: 'guarded-write', database: true,
      packageScripts: ['cli:reset-mfa'], budget: short,
      operations: { preview: 'read-only', apply: 'guarded-write' }, safety: 'shared-invocation',
      boundary: 'Recovery-code/MFA/session mutations and domain audit are one transaction; Redis revocation follows the durable commit.',
    },
    {
      commandVersion: 1,
      command: 'seed-default-role-permissions', source: 'src/cli/seed-default-role-permissions.ts', mode: 'guarded-write', database: true,
      packageScripts: ['cli:seed-role-permissions'], budget: batch,
      operations: { plan: 'read-only', apply: 'guarded-write' }, safety: 'shared-invocation',
      boundary: 'Preserve reviewed plan fingerprint or deliberate --restore-defaults; seed writes are autocommitted per link, so started/failed operator audit and idempotent retry are the safety boundary.',
    },
    {
      commandVersion: 1,
      command: 'secrets', source: 'src/cli/secrets.ts', mode: 'mixed', database: true,
      packageScripts: [], budget: batch,
      operations: { status: 'read-only', pins: 'artifact-output', reencryptMfaPreview: 'read-only', reencryptMfa: 'guarded-write', reencryptSettingsPreview: 'read-only', reencryptSettings: 'guarded-write', webhookSecret: 'artifact-output' }, safety: 'shared-invocation',
      boundary: 'DB re-encryption is keyset-paged and compare-and-set; pins/webhook-secret are local secret-output commands and never enter the audit payload.',
    },
    {
      commandVersion: 1,
      command: 'settings-secret-inventory', source: 'src/cli/settings-secret-inventory.ts', mode: 'guarded-write', database: true,
      packageScripts: ['cli:settings-secret-inventory'], budget: batch,
      operations: { inventory: 'read-only', repair: 'guarded-write' }, safety: 'shared-invocation',
      boundary: 'Inventory/repair is keyset-paged and compare-and-set with read-back proof; preserve key-id confirmation and encrypted-value secrecy.',
    },
    {
      commandVersion: 2,
      command: 'worker-health', source: 'src/cli/worker-health.ts', mode: 'health', database: false,
      packageScripts: [], budget: short,
      operations: { probe: 'health' }, safety: 'health-only',
      boundary: 'Docker health probe performs one bounded three-key Redis MGET within the existing four-second deadline; the configured stale threshold is mirrored from AppSetting, with no database target or approval.',
    },
  ]),
  supportFiles: Object.freeze([
    'src/cli/assets-demo-inventory.ts',
    'src/cli/safety/cli-command-manifest.ts',
    'src/cli/safety/cli-database.ts',
    'src/cli/safety/cli-invocation.ts',
    'src/cli/safety/cli-manifest-digest.ts',
    'src/cli/safety/cli-operator-audit.ts',
    'src/cli/safety/cli-operation-checkpoints.ts',
    'src/cli/safety/cli-target.ts',
  ]),
  seedEntrypoint: Object.freeze({
    source: 'src/seed-database.ts',
    mode: 'bootstrap',
    packageScripts: ['db:seed', 'db:init'],
    boundary: 'Idempotent installation/bootstrap seed; system actor; remains separate from operational CLI approvals and keeps the W1.21 common-pool/metrics refactor out of scope.',
  }),
});

export function cliBudgetFor(command: string): CliExecutionBudget {
  const entry = cliCommandManifest.entries.find((candidate) => candidate.command === command);
  if (entry?.budget === undefined) throw new Error(`CLI_BUDGET_NOT_REGISTERED:${command}`);
  return entry.budget;
}

export function cliCommandVersionFor(command: string): number {
  const entry = cliCommandManifest.entries.find((candidate) => candidate.command === command);
  if (entry === undefined) throw new Error(`CLI_COMMAND_NOT_REGISTERED:${command}`);
  return entry.commandVersion;
}
