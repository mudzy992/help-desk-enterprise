/* global AbortSignal, console, fetch */
import { createHash } from 'node:crypto';
import { writeFileSync } from 'node:fs';
import process from 'node:process';
import { URL } from 'node:url';
import pg from 'pg';

const { Client } = pg;
const confirmation = 'repair-appsetting-index-4df52bff0f6b9e11';
const expectedServerFingerprint = '4df52bff0f6b9e11';
const expectedTargetRows = [
  {
    key: 'private.ticket.bulkActions.broadcast.requirePreview',
    keepId: 'cmvdgsixu00z201pebgb1wgap',
    deleteId: 'cmw8yeq0c00ik01owlah5wcw5',
    valueFingerprint: 'b326b5062b2f0e69046810717534cb09',
  },
  {
    key: 'private.ticket.bulkActions.broadcast.requiredFieldsCsv',
    keepId: 'cmw591f3n00iw01o68d9vo1d8',
    deleteId: 'cmvdgsiyg00zl01peq8dgot6q',
    valueFingerprint: 'd7c39eb5efa7b843b960a94e69146f10',
  },
  {
    key: 'private.collaboration.followOnReply',
    keepId: 'cmw591ern00at01o66ydyw8t9',
    deleteId: 'cmvdgsin000ri01pe48t3txnk',
    valueFingerprint: '68934a3e9455fa72420237eb05902327',
  },
  {
    key: 'private.collaboration.followers.enabled',
    keepId: 'cmw591eug00d101o6pdl92geu',
    deleteId: 'cmvdgsipw00tr01pelz498a41',
    valueFingerprint: 'b326b5062b2f0e69046810717534cb09',
  },
];
const reportPath = process.env.GITHUB_STEP_SUMMARY
  ? `${process.env.RUNNER_TEMP ?? '/tmp'}/appsetting-repair-evidence.md`
  : '/tmp/appsetting-repair-evidence.md';
let client;
let transactionOpen = false;
let action = 'preflight';
let beforeRows = [];
let target;
let committed = false;

function writeReport(lines) {
  const backup = beforeRows.length
    ? `\n## Before-image backup of deleted, non-secret rows\n\n\`\`\`json\n${JSON.stringify(beforeRows.filter((row) => row.id && expectedTargetRows.some((item) => item.deleteId === row.id)), null, 2)}\n\`\`\`\n`
    : '';
  const body = `# AppSetting duplicate repair evidence\n\n${lines.join('\n')}\n${backup}`;
  writeFileSync(reportPath, body, { mode: 0o600 });
  if (process.env.GITHUB_STEP_SUMMARY) {
    writeFileSync(process.env.GITHUB_STEP_SUMMARY, body, { flag: 'a', mode: 0o600 });
  }
}

function serverFingerprint(identity) {
  return createHash('sha256').update(JSON.stringify(identity)).digest('hex').slice(0, 16);
}

function urlTarget(connectionString) {
  const url = new URL(connectionString);
  if (!['postgres:', 'postgresql:'].includes(url.protocol)) throw new Error('Database URL must use PostgreSQL.');
  const database = decodeURIComponent(url.pathname.replace(/^\//u, '')).trim();
  const host = url.hostname.trim().toLowerCase();
  const port = url.port || '5432';
  if (!database || !host) throw new Error('Database URL is incomplete.');
  return { database, host, port };
}

function directFingerprint({ host, port, database }) {
  return createHash('sha256').update(`${host}:${port}/${database}`).digest('hex').slice(0, 12);
}

function assertExactDuplicateInventory(groups, rows) {
  const expectedKeys = new Set(expectedTargetRows.map(({ key }) => key));
  if (
    groups.length !== expectedTargetRows.length ||
    groups.some((group) => !expectedKeys.has(group.key) || group.row_count !== 2 || group.distinct_value_count !== 1)
  ) {
    throw new Error(`Duplicate groups changed since the read-only inventory: ${JSON.stringify(groups)}`);
  }
  for (const planned of expectedTargetRows) {
    const pair = rows.filter((row) => row.key === planned.key);
    const ids = new Set(pair.map((row) => row.id));
    if (
      pair.length !== 2 ||
      !ids.has(planned.keepId) ||
      !ids.has(planned.deleteId) ||
      pair.some((row) => row.scope !== 'PRIVATE' || row.isSecret !== false || row.value_fingerprint !== planned.valueFingerprint) ||
      pair[0].value_fingerprint !== pair[1].value_fingerprint
    ) {
      throw new Error(`Rows for ${planned.key} no longer match the read-only inventory and approved keep/delete plan.`);
    }
  }
}

try {
  if (process.env.APPSETTING_REPAIR_CONFIRM !== confirmation) {
    throw new Error('Exact repair confirmation phrase is missing. No database connection was attempted.');
  }
  const databaseUrl = process.env.DATABASE_URL;
  if (!databaseUrl) throw new Error('E2E_DATABASE_URL is not configured.');
  const targetFromUrl = urlTarget(databaseUrl);
  const expectedTargetId = process.env.E2E_TARGET_ID?.trim();
  const expectedFingerprint = process.env.E2E_TARGET_DATABASE_FINGERPRINT?.trim().toLowerCase();
  if (!/^e2e-[a-zA-Z0-9][a-zA-Z0-9._-]{7,59}$/u.test(expectedTargetId ?? '')) {
    throw new Error('Repository E2E target ID is missing or malformed.');
  }
  if (!/^[a-f0-9]{12}$/u.test(expectedFingerprint ?? '')) {
    throw new Error('Repository E2E database fingerprint is missing or malformed.');
  }
  const apiUrl = process.env.E2E_API_URL?.replace(/\/$/u, '');
  if (!apiUrl) throw new Error('E2E_API_URL is not configured.');
  const response = await fetch(`${apiUrl}/health/e2e-target`, {
    headers: { accept: 'application/json' },
    signal: AbortSignal.timeout(10_000),
  });
  if (!response.ok) throw new Error(`E2E target attestation returned HTTP ${response.status}.`);
  const attestation = await response.json();
  if (
    attestation?.disposable !== true ||
    !['development', 'staging', 'test'].includes(attestation?.environment) ||
    attestation?.targetId !== expectedTargetId ||
    String(attestation?.databaseFingerprint).toLowerCase() !== expectedFingerprint ||
    attestation?.databaseName !== targetFromUrl.database
  ) {
    throw new Error('API target attestation does not match the pinned disposable E2E database.');
  }
  const isTunnel = ['localhost', '127.0.0.1', '::1', '[::1]'].includes(targetFromUrl.host) && targetFromUrl.port === '15432';
  const tunnelConfigured = process.env.E2E_DATABASE_TUNNEL_ATTESTED === 'true';
  if (tunnelConfigured !== isTunnel) {
    throw new Error('E2E_DATABASE_URL must use the configured SSH tunnel, or the tunnel must be absent.');
  }
  if (isTunnel) {
    if (process.env.E2E_DATABASE_TUNNEL_ATTESTED !== 'true' || !process.env.E2E_SSH_HOST) {
      throw new Error('Database tunnel was not attested.');
    }
  } else if (directFingerprint(targetFromUrl) !== expectedFingerprint) {
    throw new Error('E2E_DATABASE_URL does not match the API-attested database fingerprint.');
  }

  client = new Client({ connectionString: databaseUrl, connectionTimeoutMillis: 15_000 });
  await client.connect();
  const identityResult = await client.query(`
    SELECT current_database() AS database_name,
           current_schema() AS schema_name,
           current_setting('server_version_num') AS server_version_num,
           inet_server_addr()::text AS server_address,
           inet_server_port() AS server_port
  `);
  const identity = identityResult.rows[0];
  if (identity.database_name !== targetFromUrl.database || identity.schema_name !== 'public') {
    throw new Error('Connected PostgreSQL database/schema differs from the attested target.');
  }
  const fingerprint = serverFingerprint(identity);
  if (fingerprint !== expectedServerFingerprint) {
    throw new Error(`Connected server fingerprint ${fingerprint} does not match the forensic target ${expectedServerFingerprint}.`);
  }
  target = { ...attestation, serverFingerprint: fingerprint, serverVersionNum: identity.server_version_num };

  const indexMetadata = await client.query(`
    SELECT x.indisunique AS is_unique, x.indisvalid AS is_valid,
           x.indisready AS is_ready, x.indislive AS is_live,
           pg_get_indexdef(i.oid) AS definition
      FROM pg_class t
      JOIN pg_namespace n ON n.oid = t.relnamespace
      JOIN pg_index x ON x.indrelid = t.oid
      JOIN pg_class i ON i.oid = x.indexrelid
     WHERE n.nspname = 'public' AND t.relname = 'AppSetting'
       AND i.relname = 'AppSetting_key_key'
  `);
  if (
    indexMetadata.rowCount !== 1 ||
    indexMetadata.rows[0].is_unique !== true ||
    indexMetadata.rows[0].is_valid !== true ||
    indexMetadata.rows[0].is_ready !== true ||
    indexMetadata.rows[0].is_live !== true ||
    indexMetadata.rows[0].definition !== 'CREATE UNIQUE INDEX "AppSetting_key_key" ON public."AppSetting" USING btree (key)'
  ) {
    throw new Error('Expected AppSetting_key_key unique index is missing or differs from the audited definition.');
  }

  const amcheck = await client.query("SELECT 1 FROM pg_extension WHERE extname = 'amcheck'");
  if (amcheck.rowCount !== 1) throw new Error('amcheck extension is not installed; refusing repair without physical verification.');

  await client.query('BEGIN');
  transactionOpen = true;
  await client.query("SET LOCAL lock_timeout = '10s'");
  await client.query("SET LOCAL statement_timeout = '60s'");
  await client.query('LOCK TABLE public."AppSetting" IN SHARE ROW EXCLUSIVE MODE');
  await client.query('SET LOCAL enable_indexscan = off');
  await client.query('SET LOCAL enable_bitmapscan = off');
  await client.query('SET LOCAL enable_indexonlyscan = off');

  action = 'locked-duplicate-inventory';
  const groups = await client.query(`
    SELECT key, count(*)::int AS row_count,
           count(DISTINCT value)::int AS distinct_value_count
      FROM public."AppSetting"
     GROUP BY key
    HAVING count(*) > 1
     ORDER BY key
  `);
  const keys = expectedTargetRows.map(({ key }) => key);
  const duplicateRows = await client.query(
    `SELECT id, key, scope::text AS scope, "isSecret", value,
            md5(value::text) AS value_fingerprint,
            description, "createdAt", "updatedAt"
       FROM public."AppSetting"
      WHERE key = ANY($1::text[])
      ORDER BY key, "createdAt", id`,
    [keys],
  );
  assertExactDuplicateInventory(groups.rows, duplicateRows.rows);
  beforeRows = duplicateRows.rows.map((row) => ({
    id: row.id,
    key: row.key,
    scope: row.scope,
    isSecret: row.isSecret,
    value: row.value,
    valueFingerprint: row.value_fingerprint,
    description: row.description,
    createdAt: row.createdAt,
    updatedAt: row.updatedAt,
  }));
  writeReport([
    `- Target: \`${attestation.targetId}\` (${attestation.environment}; database \`${attestation.databaseName}\`; DB fingerprint \`${expectedFingerprint}\`; forensic server fingerprint \`${fingerprint}\`).`,
    '- Authorization: repository workflow dispatched with the exact confirmation phrase; this workflow is pinned to the four inventoried duplicate pairs only.',
    '- Planned retention: newest `updatedAt` row per key (the earlier `requirePreview` row is newest for that key); both rows have matching non-secret values.',
    '- Status: preflight passed; transaction has not yet committed.',
  ]);

  action = 'delete-four-inventoried-duplicates';
  const deleted = [];
  for (const planned of expectedTargetRows) {
    const result = await client.query(
      `DELETE FROM public."AppSetting"
        WHERE id = $1 AND key = $2 AND scope = 'PRIVATE' AND "isSecret" = false
          AND md5(value::text) = $3`,
      [planned.deleteId, planned.key, planned.valueFingerprint],
    );
    if (result.rowCount !== 1) throw new Error(`Guarded delete for ${planned.key} affected ${result.rowCount} rows, expected exactly one.`);
    deleted.push(planned.deleteId);
  }

  action = 'rebuild-and-check-unique-index';
  await client.query('REINDEX INDEX public."AppSetting_key_key"');
  await client.query("SET LOCAL enable_indexscan = on");
  await client.query("SET LOCAL enable_bitmapscan = on");
  await client.query("SET LOCAL enable_indexonlyscan = on");
  await client.query('SELECT bt_index_check($1::regclass, true)', ['public."AppSetting_key_key"']);

  action = 'verify-before-commit';
  const remainingGroups = await client.query(`
    SELECT key, count(*)::int AS row_count
      FROM public."AppSetting"
     GROUP BY key
    HAVING count(*) > 1
     ORDER BY key
  `);
  if (remainingGroups.rowCount !== 0) {
    throw new Error(`Duplicate AppSetting keys remain after the four guarded deletes: ${JSON.stringify(remainingGroups.rows)}`);
  }
  for (const planned of expectedTargetRows) {
    const remaining = await client.query(
      `SELECT id, scope::text AS scope, "isSecret", md5(value::text) AS value_fingerprint
         FROM public."AppSetting" WHERE key = $1`,
      [planned.key],
    );
    if (
      remaining.rowCount !== 1 || remaining.rows[0].id !== planned.keepId ||
      remaining.rows[0].scope !== 'PRIVATE' || remaining.rows[0].isSecret !== false ||
      remaining.rows[0].value_fingerprint !== planned.valueFingerprint
    ) {
      throw new Error(`Retained-row verification failed for ${planned.key}.`);
    }
  }

  action = 'commit';
  await client.query('COMMIT');
  transactionOpen = false;
  committed = true;
  writeReport([
    `- Target: \`${attestation.targetId}\` (${attestation.environment}; database \`${attestation.databaseName}\`; DB fingerprint \`${expectedFingerprint}\`; forensic server fingerprint \`${fingerprint}\`).`,
    '- Result: committed; four duplicate rows removed; four newest-value rows retained; unique index rebuilt; `bt_index_check(..., true)` passed; no duplicate `AppSetting.key` values remain.',
    `- Deleted IDs: ${expectedTargetRows.map(({ deleteId }) => `\`${deleteId}\``).join(', ')}.`,
    `- Retained IDs: ${expectedTargetRows.map(({ keepId }) => `\`${keepId}\``).join(', ')}.`,
    `- PostgreSQL server version: ${identity.server_version_num}.`,
  ]);
  console.log('AppSetting duplicate cleanup and unique-index repair committed and verified.');
} catch (error) {
  if (transactionOpen && client) {
    await client.query('ROLLBACK').catch(() => undefined);
    transactionOpen = false;
  }
  const message = String(error?.message ?? error).replace(/\s+/g, ' ').slice(0, 600);
  writeReport([
    `- Target: ${target ? `\`${target.targetId}\` (${target.environment}; database \`${target.databaseName}\`; server fingerprint \`${target.serverFingerprint}\`)` : 'not positively attested'}.`,
    `- Result: ${committed ? 'COMMITTED; see reason below for post-commit verification state' : `FAILED during \`${action}\`; ${transactionOpen ? 'transaction state unknown' : 'transaction rolled back when applicable'}`}.`,
    `- Reason: ${message}`,
  ]);
  console.error(`AppSetting repair failed at stage=${action}: ${message}`);
  process.exitCode = 1;
} finally {
  await client?.end().catch(() => undefined);
}
