import { createHash } from "node:crypto";
import { Client } from "pg";
import JSZip from "jszip";

/** The E2E client interface, kept small so the diagnostic can be tested offline. */
export type SupportBundleRequester = {
  request(path: string, init?: RequestInit): Promise<Response>;
};

const configApplyFailureCode = "CONFIG_APPLY_FAILED";
const maxSupportBundleBytes = 8 * 1024 * 1024;
const requestIdPattern =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const settingKeyPattern = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/u;
const targetIdPattern = /^e2e-[A-Za-z0-9][A-Za-z0-9._-]{7,59}$/u;
const databaseFingerprintPattern = /^[a-f0-9]{12}$/iu;
const requestCorrelationPattern = /^[A-Za-z0-9][A-Za-z0-9:_-]{0,127}$/u;

const databaseDiagnosticWindowMs = 10 * 60_000;

/**
 * Read only the request ID from the standard error body; never use arbitrary
 * response fields as a path, URL, or log excerpt.
 */
export function readConfigApplyRequestId(responseBody: string): string | null {
  try {
    const body = JSON.parse(responseBody) as {
      readonly code?: unknown;
      readonly requestId?: unknown;
    };
    return body.code === configApplyFailureCode &&
      typeof body.requestId === "string" &&
      requestIdPattern.test(body.requestId)
      ? body.requestId
      : null;
  } catch {
    return null;
  }
}

/** Extract one allowlisted AppSetting key from the redacted server summary. */
export function readConfigApplySettingKey(summary: string): string | null {
  const match = summary.match(
    /\bsettingKey=([A-Za-z0-9][A-Za-z0-9._-]{0,127})(?=\s|$)/u,
  );
  return match?.[1] === undefined || match[1] === "unknown" ? null : match[1];
}

export type ConfigApplyDatabaseTargetAttestation = {
  readonly targetId: string | null;
  readonly databaseFingerprint: string | null;
  readonly databaseName: string | null;
};

type AppSettingEvidence = {
  readonly createdAt: Date | string;
  readonly updatedAt: Date | string;
};

type SettingChangeEvidence = {
  readonly createdAt: Date | string;
  readonly requestId: string | null;
  readonly actorType: string | null;
  readonly actorSubject: string | null;
  readonly action: string | null;
  readonly writeSource: string | null;
};

type ConfigActivationEvidence = {
  readonly createdAt: Date | string;
  readonly requestId: string | null;
  readonly actorUserId: string | null;
  readonly configVersion: number | string | null;
  readonly configurationRevision: number | string | null;
  readonly snapshotContainsSettingKey: boolean | null;
};

/**
 * Read only the collided row's timestamps, setting-change metadata, recent
 * successful config activations, and current settings revision. Activation evidence
 * includes only numeric version/revision fields and whether its snapshot carried the
 * collided key. The SQL transaction is explicitly read-only, and output is
 * allowlisted: setting values, reasons, actor labels, and raw actor IDs never leave
 * this helper.
 * Database access is refused unless the workflow supplied
 * all three outputs from its disposable-target attestation step.
 */
export async function readConfigApplyDatabaseDiagnostics(input: {
  readonly databaseUrl: string | null;
  readonly settingKey: string;
  readonly observedAt?: Date;
  readonly targetAttestation: ConfigApplyDatabaseTargetAttestation;
}): Promise<string> {
  if (!isValidTargetAttestation(input.targetAttestation)) {
    return "[database diagnostics skipped: disposable target attestation unavailable]";
  }
  if (input.databaseUrl === null || input.databaseUrl.trim() === "") {
    return "[database diagnostics unavailable: database URL missing]";
  }
  if (!settingKeyPattern.test(input.settingKey)) {
    return "[database diagnostics unavailable: invalid setting key]";
  }

  const observedAt = input.observedAt ?? new Date();
  const from = new Date(observedAt.getTime() - databaseDiagnosticWindowMs);
  const to = new Date(observedAt.getTime() + 30_000);
  const client = new Client({
    connectionString: input.databaseUrl,
    connectionTimeoutMillis: 5_000,
    query_timeout: 5_000,
  });
  let transactionOpen = false;
  try {
    await client.connect();
    await client.query("BEGIN READ ONLY");
    transactionOpen = true;
    const settingResult = await client.query<AppSettingEvidence>(
      'SELECT "createdAt", "updatedAt" FROM "AppSetting" WHERE "key" = $1 LIMIT 1',
      [input.settingKey],
    );
    const changeResult = await client.query<SettingChangeEvidence>(
      `SELECT "createdAt", "requestId", "actorType", "actorSubject",
              "diff"->>'action' AS "action",
              "diff"->'after'->>'writeSource' AS "writeSource"
       FROM "ChangeLog"
       WHERE "entityType" = 'setting' AND "entityId" = $1
       ORDER BY "createdAt" DESC LIMIT 8`,
      [input.settingKey],
    );
    const activationResult = await client.query<ConfigActivationEvidence>(
      `SELECT audit."createdAt", audit."requestId", audit."actorUserId",
              version."version" AS "configVersion",
              audit."metadata"->>'configurationRevision' AS "configurationRevision",
              (version."snapshot"->'settings' ? $3) AS "snapshotContainsSettingKey"
       FROM "AuditLog" AS audit
       LEFT JOIN "ConfigVersion" AS version
         ON audit."entityType" = 'config_version' AND version."id" = audit."entityId"
       WHERE audit."action" = 'config_version.activate'
         AND audit."createdAt" >= $1 AND audit."createdAt" <= $2
       ORDER BY audit."createdAt" DESC LIMIT 8`,
      [from, to, input.settingKey],
    );
    const lastUpdateAt = settingResult.rows[0]?.updatedAt;
    const lastUpdateTime =
      lastUpdateAt === undefined
        ? Number.NaN
        : lastUpdateAt instanceof Date
          ? lastUpdateAt.getTime()
          : Date.parse(lastUpdateAt);
    const updateWindow = Number.isNaN(lastUpdateTime)
      ? { from, to }
      : {
          from: new Date(lastUpdateTime - 2 * 60_000),
          to: new Date(lastUpdateTime + 2 * 60_000),
        };
    const activationNearLastUpdateResult =
      await client.query<ConfigActivationEvidence>(
        `SELECT audit."createdAt", audit."requestId", audit."actorUserId",
                version."version" AS "configVersion",
                audit."metadata"->>'configurationRevision' AS "configurationRevision",
                (version."snapshot"->'settings' ? $3) AS "snapshotContainsSettingKey"
         FROM "AuditLog" AS audit
         LEFT JOIN "ConfigVersion" AS version
           ON audit."entityType" = 'config_version' AND version."id" = audit."entityId"
         WHERE audit."action" = 'config_version.activate'
           AND audit."createdAt" >= $1 AND audit."createdAt" <= $2
         ORDER BY audit."createdAt" DESC LIMIT 8`,
        [updateWindow.from, updateWindow.to, input.settingKey],
      );
    const revisionResult = await client.query<{ readonly revision: string }>(
      'SELECT "revision"::text AS "revision" FROM "ConfigRevision" WHERE "id" = $1 LIMIT 1',
      ["settings"],
    );
    await client.query("COMMIT");
    transactionOpen = false;
    return summarizeConfigApplyDatabaseEvidence({
      settingKey: input.settingKey,
      setting: settingResult.rows[0] ?? null,
      changes: changeResult.rows,
      recentConfigActivations: activationResult.rows,
      configActivationsNearLastSettingUpdate:
        activationNearLastUpdateResult.rows,
      currentSettingsRevision: revisionResult.rows[0]?.revision ?? null,
    });
  } catch {
    return "[database diagnostics unavailable: read-only query failed; details suppressed]";
  } finally {
    if (transactionOpen) {
      await client.query("ROLLBACK").catch(() => undefined);
    }
    await client.end().catch(() => undefined);
  }
}

/** Format only a bounded subset of metadata from the collided key's DB history. */
export function summarizeConfigApplyDatabaseEvidence(input: {
  readonly settingKey: string;
  readonly setting: AppSettingEvidence | null;
  readonly changes: readonly SettingChangeEvidence[];
  readonly recentConfigActivations: readonly ConfigActivationEvidence[];
  readonly configActivationsNearLastSettingUpdate: readonly ConfigActivationEvidence[];
  readonly currentSettingsRevision: string | null;
}): string {
  const settingState =
    input.setting === null
      ? "row=missing"
      : `row=present createdAt=${formatTimestamp(input.setting.createdAt)} updatedAt=${formatTimestamp(input.setting.updatedAt)}`;
  const revision =
    input.currentSettingsRevision !== null &&
    /^\d{1,30}$/u.test(input.currentSettingsRevision)
      ? input.currentSettingsRevision
      : "unknown";
  const lines = [
    `database settingKey=${input.settingKey} ${settingState} currentSettingsRevision=${revision}`,
  ];

  if (input.changes.length === 0) {
    lines.push(
      "database settingChangeLog=no retained history rows for this key",
    );
  } else {
    for (const change of input.changes.slice(0, 8)) {
      const actorType =
        change.actorType === "user" || change.actorType === "system"
          ? change.actorType
          : "unknown";
      const action =
        change.action === "create" ||
        change.action === "update" ||
        change.action === "delete"
          ? change.action
          : "unknown";
      const requestId =
        typeof change.requestId === "string" &&
        requestCorrelationPattern.test(change.requestId)
          ? change.requestId
          : "unavailable";
      const source = readWriteSource(change.writeSource, requestId, actorType);
      const actorFingerprint = fingerprintActor(change.actorSubject);
      lines.push(
        `database settingChange at=${formatTimestamp(change.createdAt)} action=${action} ` +
          `actorType=${actorType} source=${source} requestId=${requestId} actorFingerprint=${actorFingerprint}`,
      );
    }
  }

  if (input.recentConfigActivations.length === 0) {
    lines.push(
      "database recentConfigActivations=none in the 10-minute diagnostic window",
    );
  } else {
    for (const activation of input.recentConfigActivations.slice(0, 8)) {
      lines.push(formatConfigActivation("configActivation", activation));
    }
  }

  if (input.configActivationsNearLastSettingUpdate.length === 0) {
    lines.push("database configActivationsNearLastSettingUpdate=none");
  } else {
    for (const activation of input.configActivationsNearLastSettingUpdate.slice(
      0,
      8,
    )) {
      lines.push(
        formatConfigActivation(
          "configActivationNearLastSettingUpdate",
          activation,
        ),
      );
    }
  }

  return lines.map((line) => `- ${line}`).join("\n");
}

function formatConfigActivation(
  label: "configActivation" | "configActivationNearLastSettingUpdate",
  activation: ConfigActivationEvidence,
): string {
  const requestId =
    typeof activation.requestId === "string" &&
    requestCorrelationPattern.test(activation.requestId)
      ? activation.requestId
      : "unavailable";
  const actorFingerprint = fingerprintActor(activation.actorUserId);
  const configVersion = formatSafeCounter(activation.configVersion);
  const configurationRevision = formatSafeCounter(
    activation.configurationRevision,
  );
  const snapshotContainsSettingKey =
    activation.snapshotContainsSettingKey === true ? "yes" : "unknown";
  return (
    `database ${label} at=${formatTimestamp(activation.createdAt)} ` +
    `requestId=${requestId} actorFingerprint=${actorFingerprint} ` +
    `configVersion=${configVersion} configurationRevision=${configurationRevision} ` +
    `snapshotContainsSettingKey=${snapshotContainsSettingKey}`
  );
}

function formatSafeCounter(value: number | string | null): string {
  const text = typeof value === "number" ? String(value) : value;
  return typeof text === "string" && /^\d{1,30}$/u.test(text)
    ? text
    : "unknown";
}

function isValidTargetAttestation(
  value: ConfigApplyDatabaseTargetAttestation,
): boolean {
  return (
    typeof value.targetId === "string" &&
    targetIdPattern.test(value.targetId.trim()) &&
    typeof value.databaseFingerprint === "string" &&
    databaseFingerprintPattern.test(value.databaseFingerprint.trim()) &&
    typeof value.databaseName === "string" &&
    value.databaseName.trim().length > 0 &&
    value.databaseName.length <= 128
  );
}

function fingerprintActor(value: string | null): string {
  return typeof value === "string" && value.length > 0
    ? createHash("sha256").update(value).digest("hex").slice(0, 12)
    : "none";
}

function readWriteSource(
  value: string | null,
  requestId: string,
  actorType: "system" | "user" | "unknown",
): string {
  if (value === "install" || value === "system") return value;
  if (requestId.startsWith("settings-cli:")) return "cli";
  if (requestId.startsWith("settings-install:")) return "install";
  if (requestId.startsWith("settings-system:")) return "system";
  if (actorType === "user") return "authenticated-settings-writer";
  return actorType === "system" ? "system-settings-writer" : "unknown";
}

function formatTimestamp(value: Date | string): string {
  const timestamp = value instanceof Date ? value : new Date(value);
  return Number.isNaN(timestamp.getTime())
    ? "unknown"
    : timestamp.toISOString();
}

/**
 * Fetch the existing SuperAdmin support bundle, but keep the archive in memory,
 * extract only recent-logs.jsonl, and return a small structured excerpt for the
 * exact failed request. The bundle's config snapshot and audit export are never
 * written to disk, printed, or uploaded as CI artifacts.
 */
export async function readConfigApplyServerDiagnostics(
  requester: SupportBundleRequester,
  requestId: string,
): Promise<string> {
  if (!requestIdPattern.test(requestId)) {
    return "[server diagnostics unavailable: invalid request ID]";
  }

  let response: Response;
  try {
    response = await requester.request("/support-bundle", {
      signal: AbortSignal.timeout(15_000),
    });
  } catch {
    return "[server diagnostics unavailable: support bundle request failed; details suppressed]";
  }
  if (!response.ok) {
    return `[server diagnostics unavailable: support bundle HTTP ${response.status}]`;
  }

  let archiveBytes: Buffer | null;
  try {
    archiveBytes = await readResponseBodyBounded(
      response,
      maxSupportBundleBytes,
    );
  } catch {
    return "[server diagnostics unavailable: support bundle read failed; details suppressed]";
  }
  if (archiveBytes === null) {
    return "[server diagnostics unavailable: support bundle exceeded the 8 MiB diagnostic limit]";
  }

  try {
    const archive = await JSZip.loadAsync(archiveBytes);
    const logsFile = archive.file("recent-logs.jsonl");
    if (logsFile === null) {
      return "[server diagnostics unavailable: recent logs were not included in the support bundle]";
    }
    const recentLogs = await logsFile.async("string");
    return summarizeConfigApplyLogEntries(recentLogs, requestId);
  } catch {
    return "[server diagnostics unavailable: support bundle parse failed; details suppressed]";
  }
}

/** Pure filter/formatter: no raw log message or non-matching request is emitted. */
export function summarizeConfigApplyLogEntries(
  recentLogsJsonl: string,
  requestId: string,
): string {
  if (!requestIdPattern.test(requestId)) {
    return "[server diagnostics unavailable: invalid request ID]";
  }

  const summaries: string[] = [];
  for (const line of recentLogsJsonl.split(/\r?\n/u)) {
    if (line.length === 0) continue;
    let entry: unknown;
    try {
      entry = JSON.parse(line) as unknown;
    } catch {
      continue;
    }
    if (typeof entry !== "object" || entry === null) continue;

    const record = entry as {
      readonly requestId?: unknown;
      readonly message?: unknown;
    };
    if (record.requestId !== requestId || typeof record.message !== "string")
      continue;

    const message = record.message;
    if (message.includes("config_settings_key_conflict")) {
      const attempt = readField(message, /\bretry=(\d{1,2})\b/u) ?? "unknown";
      summaries.push(
        `event=retry attempt=${attempt}${readSettingsContext(message)}`,
      );
      continue;
    }
    if (message.includes("config_version_apply_failed")) {
      const phase =
        readField(message, /\bphase=([A-Za-z0-9_-]{1,24})\b/u) ?? "unknown";
      const errorType =
        message.match(/\n([A-Za-z][A-Za-z0-9]{0,63}Error):/u)?.[1] ?? "unknown";
      const code =
        readField(message, /\bcode=([A-Z0-9_-]{1,64})\b/u) ?? "unknown";
      summaries.push(
        `event=apply_failed phase=${phase}${readSettingsContext(message)} errorType=${errorType} code=${code}`,
      );
    }
  }

  if (summaries.length === 0) {
    return "[no matching config-apply diagnostic was present for this request ID; logs may be disabled, expired, or served by another instance]";
  }
  return summaries
    .slice(0, 4)
    .map((summary) => `- ${summary}`)
    .join("\n");
}

function readSettingsContext(message: string): string {
  const settingKey =
    readField(message, /\bsettingKey=([A-Za-z0-9._-]{1,128})\b/u) ?? "unknown";
  const lockAcquired = readField(
    message,
    /\bsettingsLockAcquired=(true|false)\b/u,
  );
  const lockState =
    lockAcquired === "true"
      ? "acquired"
      : lockAcquired === "false"
        ? "not-acquired"
        : "unknown";
  const revision =
    readField(message, /\bsettingsRevision=(\d{1,30})\b/u) ?? "unknown";
  return ` settingKey=${settingKey} settingsLock=${lockState} settingsRevision=${revision}`;
}

function readField(message: string, pattern: RegExp): string | null {
  return message.match(pattern)?.[1] ?? null;
}

async function readResponseBodyBounded(
  response: Response,
  maximumBytes: number,
): Promise<Buffer | null> {
  const reader = response.body?.getReader();
  if (reader === undefined) return Buffer.alloc(0);

  const chunks: Uint8Array[] = [];
  let totalBytes = 0;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      if (value === undefined) continue;
      totalBytes += value.byteLength;
      if (totalBytes > maximumBytes) {
        await reader.cancel();
        return null;
      }
      chunks.push(value);
    }
  } finally {
    reader.releaseLock();
  }
  return Buffer.concat(chunks, totalBytes);
}
