/* global console */
import { createHash } from 'node:crypto';
import process from 'node:process';
import pg from 'pg';

const { Pool } = pg;
const settingKey = 'private.ticket.bulkActions.broadcast.requirePreview';
const emailSettingKey = 'private.notifications.email.enabled';
const forensicRequestIds = [
  '7dd4a9ec-78ca-45c4-b315-63e537f1049e',
  '3c50c13f-1a9f-4e19-a587-1276e646a07c',
  '370db70a-1b8e-4dfa-ab3f-8db83837ff6f',
  '1c83350b-4f28-4d16-937d-8136bb693f11',
  'a4c84ab6-7993-4f31-9849-e4a9717851a5',
  '908d1fc8-6e46-4e33-959a-072d91698ef5',
  '4a1a23d4-f98c-4332-9c5d-40347bc6c36e',
  '4588c98f-df4d-430b-9b9f-f5723d3de2d3',
  '777a0303-a251-45c4-ac98-ef66be4a0473',
  '508e4040-119a-47a3-a3b2-24f45e74556f',
  '0dc96fe8-21f9-425d-aa30-4c6141286e6f',
];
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
  stage = 'app-setting-row-identity';
  const setting = await client.query(
    `SELECT tableoid::regclass::text AS source_relation,
            tableoid::oid AS source_relation_oid,
            id, key, char_length(key) AS key_characters,
            octet_length(key) AS key_bytes,
            encode(convert_to(key, 'UTF8'), 'hex') AS key_utf8_hex,
            scope::text AS scope, "isSecret", value AS setting_value,
            "createdAt", "updatedAt"
       FROM "AppSetting"
      WHERE key = $1
      ORDER BY "createdAt", id`,
    [settingKey],
  );

  stage = 'email-setting-row-state';
  const emailSetting = await client.query(
    `SELECT id, key, scope::text AS scope, "isSecret", value AS setting_value,
            "createdAt", "updatedAt"
       FROM "AppSetting"
      WHERE key = $1
      ORDER BY "createdAt", id`,
    [emailSettingKey],
  );

  stage = 'app-setting-duplicate-key-summary';
  const duplicateSettingKeys = await client.query(
    `SELECT md5(key) AS key_fingerprint,
            count(*)::int AS row_count,
            bool_or("isSecret") AS has_secret_row,
            min("createdAt") AS first_created_at,
            max("createdAt") AS last_created_at
       FROM "AppSetting"
      GROUP BY key
     HAVING count(*) > 1
      ORDER BY row_count DESC, key_fingerprint
      LIMIT 50`,
  );

  stage = 'app-setting-duplicate-row-inventory';
  const duplicateSettingRows = await client.query(
    `WITH duplicate_keys AS (
       SELECT key
         FROM "AppSetting"
        GROUP BY key
       HAVING count(*) > 1
        ORDER BY count(*) DESC, md5(key)
        LIMIT 50
     )
     SELECT setting.key,
            setting.id,
            setting.scope::text AS scope,
            setting."isSecret",
            md5(setting.value::text) AS value_fingerprint,
            setting."createdAt",
            setting."updatedAt"
       FROM "AppSetting" AS setting
       JOIN duplicate_keys USING (key)
      ORDER BY setting.key, setting."createdAt", setting.id`,
  );

  stage = 'app-setting-relation-resolution';
  const relation = await client.query(`
    SELECT current_schema() AS current_schema,
           current_schemas(true) AS effective_search_path,
           resolved.oid AS resolved_relation_oid,
           namespace.nspname AS resolved_schema,
           resolved.relname AS resolved_relation,
           resolved.relkind,
           resolved.relpersistence,
           resolved.relispartition
      FROM (SELECT to_regclass('"AppSetting"')::oid AS oid) AS lookup
      LEFT JOIN pg_class resolved ON resolved.oid = lookup.oid
      LEFT JOIN pg_namespace namespace ON namespace.oid = resolved.relnamespace
  `);

  stage = 'app-setting-access-path-comparison';
  await client.query('SET LOCAL enable_seqscan = off');
  await client.query('SET LOCAL enable_bitmapscan = off');
  await client.query('SET LOCAL enable_indexonlyscan = off');
  const indexPathRows = await client.query(
    `SELECT id FROM "AppSetting" WHERE key = $1 ORDER BY id`,
    [settingKey],
  );
  await client.query('SET LOCAL enable_indexscan = off');
  await client.query('SET LOCAL enable_seqscan = on');
  const sequentialPathRows = await client.query(
    `SELECT id FROM "AppSetting" WHERE key = $1 ORDER BY id`,
    [settingKey],
  );
  const accessPathComparison = {
    indexPathIds: indexPathRows.rows.map((row) => row.id),
    sequentialPathIds: sequentialPathRows.rows.map((row) => row.id),
    sameVisibleRows:
      JSON.stringify(indexPathRows.rows.map((row) => row.id)) ===
      JSON.stringify(sequentialPathRows.rows.map((row) => row.id)),
  };

  stage = 'app-setting-unique-index';
  const constraint = await client.query(`
    SELECT n.nspname AS schema_name,
           t.relname AS table_name,
           t.oid AS table_oid,
           i.relname AS index_name,
           i.oid AS index_oid,
           x.indisunique AS is_unique,
           x.indisvalid AS is_valid,
           x.indisready AS is_ready,
           x.indislive AS is_live,
           pg_get_indexdef(i.oid) AS index_definition
      FROM pg_class t
      JOIN pg_namespace n ON n.oid = t.relnamespace
      JOIN pg_index x ON x.indrelid = t.oid
      JOIN pg_class i ON i.oid = x.indexrelid
     WHERE i.relname = 'AppSetting_key_key'
     ORDER BY n.nspname, t.relname
  `);

  stage = 'app-setting-index-physical-check';
  const amcheckExtension = await client.query(
    `SELECT extversion FROM pg_extension WHERE extname = 'amcheck'`,
  );
  let appSettingIndexCheck = { available: false, result: null, error: null };
  if (amcheckExtension.rows.length > 0) {
    await client.query('SAVEPOINT app_setting_index_check');
    try {
      await client.query(
        `SELECT bt_index_check($1::regclass, true)`,
        ['public."AppSetting_key_key"'],
      );
      await client.query('RELEASE SAVEPOINT app_setting_index_check');
      appSettingIndexCheck = { available: true, result: 'passed', error: null };
    } catch (error) {
      await client.query('ROLLBACK TO SAVEPOINT app_setting_index_check');
      await client.query('RELEASE SAVEPOINT app_setting_index_check');
      appSettingIndexCheck = {
        available: true,
        result: 'failed',
        error: {
          code: error?.code ? String(error.code) : 'unknown',
          message: String(error?.message ?? 'unknown').replace(/\\s+/g, ' ').slice(0, 180),
        },
      };
    }
  }

  stage = 'app-setting-constraint-metadata';
  const constraints = await client.query(`
    SELECT conname AS constraint_name,
           contype AS constraint_type,
           convalidated AS is_validated,
           condeferrable AS is_deferrable,
           condeferred AS initially_deferred,
           pg_get_constraintdef(oid, true) AS definition
      FROM pg_constraint
     WHERE conrelid = to_regclass('"AppSetting"')
     ORDER BY conname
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
    `SELECT id, version, status::text AS status, "createdAt", "updatedAt", "activatedAt",
            snapshot ->> 'rollbackOfVersion' AS rollback_of_version,
            snapshot ->> 'capturedAt' AS snapshot_captured_at,
            snapshot -> 'settings' -> $1 AS snapshot_setting_value,
            snapshot -> 'settings' -> $2 AS snapshot_email_setting_value,
            snapshot -> 'scopes' AS snapshot_scopes,
            "snapshotHash" AS snapshot_hash,
            "snapshotBytes" AS snapshot_bytes,
            "snapshotRedactedAt" AS snapshot_redacted_at,
            COALESCE((snapshot -> 'settings') ? $1, false) AS snapshot_contains_setting_key
       FROM "ConfigVersion"
      WHERE version BETWEEN 300 AND 340 OR status = 'ACTIVE'
      ORDER BY version DESC
      LIMIT 60`,
    [settingKey, emailSettingKey],
  );

  stage = 'config-catalog-current-state';
  const catalogState = await client.query(
    `SELECT version.id, version.version, version.status::text AS status,
            version.snapshot ->> 'capturedAt' AS snapshot_captured_at,
            COALESCE(version.snapshot -> 'catalog' -> 'services', '[]'::jsonb) AS snapshot_services,
            COALESCE(version.snapshot -> 'forms' -> 'versions', '[]'::jsonb) AS snapshot_form_versions
       FROM "ConfigVersion" AS version
      WHERE version.version IN (307, 308)
      ORDER BY version.version`,
  );
  const currentCatalog = await client.query(
    `SELECT 'service' AS entity_type, id, slug, lifecycle::text AS lifecycle
       FROM "Service"
      UNION ALL
     SELECT 'formVersion' AS entity_type, id, "serviceId" AS slug, status::text AS lifecycle
       FROM "FormVersion"
      ORDER BY entity_type, id`,
  );
  const catalogTimeline = await client.query(
    `SELECT version, status::text AS status, "createdAt" AS created_at,
            snapshot ->> 'capturedAt' AS captured_at,
            jsonb_array_length(COALESCE(snapshot -> 'catalog' -> 'services', '[]'::jsonb)) AS service_count,
            jsonb_array_length(COALESCE(snapshot -> 'forms' -> 'versions', '[]'::jsonb)) AS form_version_count
       FROM "ConfigVersion"
      WHERE version BETWEEN 280 AND 340 OR status = 'ACTIVE'
      ORDER BY version`,
  );
  const catalogChangeSummary = await client.query(
    `SELECT "entityType" AS entity_type, diff ->> 'action' AS action,
            count(*)::int AS event_count, min("createdAt") AS first_seen,
            max("createdAt") AS last_seen,
            count(*) FILTER (WHERE "requestId" IS NOT NULL)::int AS with_request_id
       FROM "ChangeLog"
      WHERE "createdAt" >= TIMESTAMPTZ '2026-12-14 00:00:00+00'
        AND ("entityType" IN ('service', 'service_category', 'service_form', 'service_form_version')
             OR diff ->> 'action' LIKE 'service.%'
             OR diff ->> 'action' LIKE 'service_form.%')
      GROUP BY "entityType", diff ->> 'action'
      ORDER BY first_seen, entity_type, action`,
  );
  const catalogChangeSample = await client.query(
    `SELECT id, "entityType" AS entity_type, "entityId" AS entity_id,
            diff ->> 'action' AS action, diff -> 'before' ->> 'name' AS before_name,
            diff -> 'before' ->> 'slug' AS before_slug, reason, "requestId" AS request_id,
            "actorType" AS actor_type, "createdAt" AS created_at
       FROM "ChangeLog"
      WHERE "createdAt" >= TIMESTAMPTZ '2026-12-14 00:00:00+00'
        AND (diff ->> 'action' IN ('service.delete', 'service_form.delete', 'service_form.version_delete')
             OR "entityType" IN ('service', 'service_form', 'service_form_version'))
      ORDER BY "createdAt" DESC, id DESC
      LIMIT 150`,
  );
  const changeLogMaintenance = await client.query(
    `SELECT operation, "rowsAffected" AS rows_affected, reason,
            "dbUser" AS db_user, "statementAt" AS statement_at
       FROM "ChangeLogMaintenance"
      WHERE "statementAt" >= TIMESTAMPTZ '2026-12-14 00:00:00+00'
      ORDER BY "statementAt" DESC
      LIMIT 100`,
  );

  stage = 'config-snapshot-diff';
  const snapshotDiff = await client.query(
    `WITH pairs(left_version, right_version) AS (
       VALUES (305, 306), (306, 307), (307, 308), (308, 309)
     ), snapshots AS (
       SELECT version, COALESCE(snapshot -> 'settings', '{}'::jsonb) AS settings
         FROM "ConfigVersion"
        WHERE version IN (305, 306, 307, 308, 309)
     ), keys AS (
       SELECT pairs.left_version, pairs.right_version, setting.key AS setting_key
         FROM pairs
         JOIN snapshots AS left_snapshot ON left_snapshot.version = pairs.left_version
         CROSS JOIN LATERAL jsonb_object_keys(left_snapshot.settings) AS setting(key)
       UNION
       SELECT pairs.left_version, pairs.right_version, setting.key AS setting_key
         FROM pairs
         JOIN snapshots AS right_snapshot ON right_snapshot.version = pairs.right_version
         CROSS JOIN LATERAL jsonb_object_keys(right_snapshot.settings) AS setting(key)
     ), differences AS (
       SELECT keys.left_version, keys.right_version, keys.setting_key,
              left_snapshot.settings -> keys.setting_key AS left_value,
              right_snapshot.settings -> keys.setting_key AS right_value
         FROM keys
         JOIN snapshots AS left_snapshot ON left_snapshot.version = keys.left_version
         JOIN snapshots AS right_snapshot ON right_snapshot.version = keys.right_version
        WHERE left_snapshot.settings -> keys.setting_key
              IS DISTINCT FROM right_snapshot.settings -> keys.setting_key
     )
     SELECT left_version, right_version, setting_key,
            left_value IS NOT NULL AS left_value_present,
            right_value IS NOT NULL AS right_value_present,
            md5(COALESCE(left_value, 'null'::jsonb)::text) AS left_value_fingerprint,
            md5(COALESCE(right_value, 'null'::jsonb)::text) AS right_value_fingerprint
       FROM differences
      ORDER BY left_version, right_version, setting_key
      LIMIT 500`,
  );

  stage = 'config-audit-correlation';
  const auditSchema = await client.query(
    `SELECT table_name, column_name
       FROM information_schema.columns
      WHERE table_schema = current_schema()
        AND table_name IN ('AuditLog', 'ConfigVersion')
      ORDER BY table_name, ordinal_position`,
  );
  let auditRows = [];
  let auditQueryError = null;
  try {
    const audit = await client.query(
      `SELECT audit.action,
              audit."entityType" AS entity_type,
              version.version AS config_version,
              audit."requestId" AS request_id,
              audit.metadata ->> 'version' AS metadata_version,
              audit.metadata ->> 'status' AS metadata_status,
              audit.metadata ->> 'valid' AS validation_valid,
              audit.metadata ->> 'issueCount' AS validation_issue_count,
              CASE WHEN audit."actorUserId" IS NULL THEN NULL ELSE left(md5(audit."actorUserId"), 12) END AS actor_fingerprint,
              audit."createdAt" AS created_at
         FROM "AuditLog" AS audit
         LEFT JOIN "ConfigVersion" AS version
           ON audit."entityType" = 'config_version' AND audit."entityId" = version.id
        WHERE audit."requestId" = ANY($1::text[])
           OR version.version BETWEEN 306 AND 309
        ORDER BY audit."createdAt", audit.id`,
      [forensicRequestIds],
    );
    auditRows = audit.rows;
  } catch (error) {
    auditQueryError = {
      code: error?.code ? String(error.code) : 'unknown',
      message: String(error?.message ?? 'unknown').replace(/\s+/g, ' ').slice(0, 180),
    };
  }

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
        emailSettingKey,
        settingRows: setting.rows,
        duplicateSettingKeys: duplicateSettingKeys.rows,
        duplicateSettingRows: duplicateSettingRows.rows,
        emailSettingRows: emailSetting.rows,
        resolvedRelation: relation.rows,
        accessPathComparison,
        uniqueKeyIndexes: constraint.rows,
        appSettingIndexCheck,
        constraints: constraints.rows,
        userTriggers: triggers.rows,
        configSnapshotSettingDiffs: snapshotDiff.rows,
        configCatalogSnapshots: catalogState.rows,
        currentCatalogEntities: currentCatalog.rows,
        configCatalogTimeline: catalogTimeline.rows,
        configCatalogChangeSummary: catalogChangeSummary.rows,
        configCatalogChangeSample: catalogChangeSample.rows,
        changeLogMaintenance: changeLogMaintenance.rows,
        configAuditSchema: auditSchema.rows,
        configAuditCorrelation: auditRows,
        configAuditQueryError: auditQueryError,
        latestConfigVersions: versions.rows.map((row) => ({
          id: row.id,
          version: row.version,
          status: row.status,
          createdAt: row.createdAt,
          updatedAt: row.updatedAt,
          activatedAt: row.activatedAt,
          rollbackOfVersion: row.rollback_of_version,
          snapshotCapturedAt: row.snapshot_captured_at,
          snapshotSettingValue: row.snapshot_setting_value,
          snapshotEmailSettingValue: row.snapshot_email_setting_value,
          snapshotScopes: row.snapshot_scopes,
          snapshotHash: row.snapshot_hash,
          snapshotBytes: row.snapshot_bytes,
          snapshotRedactedAt: row.snapshot_redacted_at,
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
  const column =
    error !== null && typeof error === 'object' && 'column' in error
      ? String(error.column)
      : 'unknown';
  console.error(
    `Read-only config activation forensic query failed at stage=${stage} (database error code: ${code}; column: ${column}).`,
  );
  process.exitCode = 1;
} finally {
  client?.release();
  await pool.end();
}
