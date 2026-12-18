import { createHash } from 'node:crypto';
import pg from 'pg';

const { Pool } = pg;
const settingKey = 'private.ticket.bulkActions.broadcast.requirePreview';
const connectionString = process.env.DATABASE_URL;

if (process.env.CONFIG_ACTIVATION_FORENSICS_READ_ONLY !== 'true') {
  console.error('Refusing to run: explicit read-only guard is missing.');
  process.exit(2);
}
if (!connectionString) {
  console.error('Refusing to run: DATABASE_URL is not configured.');
  process.exit(2);
}

const pool = new Pool({ connectionString, max: 1, connectionTimeoutMillis: 15_000 });
let client;
let transactionOpen = false;
let stage = 'connect';

try {
  client = await pool.connect();
  stage = 'begin-read-only-transaction';
  await client.query('BEGIN READ ONLY');
  transactionOpen = true;

  stage = 'verify-read-only-transaction';
  const readOnly = await client.query('SHOW transaction_read_only');
  if (readOnly.rows[0]?.transaction_read_only !== 'on') {
    throw new Error('Read-only transaction was not enforced');
  }

  stage = 'target-identity';
  const identity = await client.query(`
    SELECT current_database() AS database_name,
           current_schema() AS schema_name,
           current_setting('server_version_num') AS server_version_num,
           inet_server_addr()::text AS server_address,
           inet_server_port() AS server_port
  `);
  const target = identity.rows[0];
  const targetFingerprint = createHash('sha256')
    .update(JSON.stringify(target))
    .digest('hex')
    .slice(0, 16);

  stage = 'app-setting-metadata';
  const setting = await client.query(
    `SELECT key, scope::text AS scope, "isSecret", "createdAt", "updatedAt"
       FROM "AppSetting"
      WHERE key = $1`,
    [settingKey],
  );

  stage = 'app-setting-unique-index';
  const constraint = await client.query(`
    SELECT i.relname AS index_name,
           pg_get_indexdef(i.oid) AS index_definition
      FROM pg_class t
      JOIN pg_namespace n ON n.oid = t.relnamespace
      JOIN pg_index x ON x.indrelid = t.oid
      JOIN pg_class i ON i.oid = x.indexrelid
     WHERE n.nspname = current_schema()
       AND t.relname = 'AppSetting'
       AND i.relname = 'AppSetting_key_key'
  `);

  stage = 'app-setting-user-triggers';
  const triggers = await client.query(`
    SELECT tgname AS trigger_name,
           pg_get_triggerdef(oid, true) AS trigger_definition
      FROM pg_trigger
     WHERE tgrelid = to_regclass(format('%I.%I', current_schema(), 'AppSetting'))
       AND NOT tgisinternal
     ORDER BY tgname
  `);

  stage = 'config-version-metadata';
  const versions = await client.query(
    `SELECT version, status::text AS status, "createdAt", "updatedAt", "activatedAt",
            COALESCE((snapshot -> 'settings') ? $1, false) AS snapshot_contains_setting_key
       FROM "ConfigVersion"
      ORDER BY version DESC
      LIMIT 60`,
    [settingKey],
  );

  await client.query('COMMIT');
  transactionOpen = false;

  console.log(
    JSON.stringify(
      {
        readOnly: true,
        targetFingerprint,
        serverVersionNum: target.server_version_num,
        schema: target.schema_name,
        settingKey,
        settingRows: setting.rows.map((row) => ({
          key: row.key,
          scope: row.scope,
          isSecret: row.isSecret,
          createdAt: row.createdAt,
          updatedAt: row.updatedAt,
        })),
        uniqueKeyIndex: constraint.rows,
        userTriggers: triggers.rows,
        latestConfigVersions: versions.rows.map((row) => ({
          version: row.version,
          status: row.status,
          createdAt: row.createdAt,
          updatedAt: row.updatedAt,
          activatedAt: row.activatedAt,
          snapshotContainsSettingKey: row.snapshot_contains_setting_key,
        })),
      },
      null,
      2,
    ),
  );
} catch (error) {
  if (transactionOpen && client !== undefined) {
    await client.query('ROLLBACK').catch(() => undefined);
    transactionOpen = false;
  }
  const code =
    error !== null && typeof error === 'object' && 'code' in error
      ? String(error.code)
      : 'unknown';
  console.error(
    `Read-only config activation forensic query failed at stage=${stage} (database error code: ${code}).`,
  );
  process.exitCode = 1;
} finally {
  client?.release();
  await pool.end();
}
