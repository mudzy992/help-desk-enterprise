import JSZip from "jszip";

/** The E2E client interface, kept small so the diagnostic can be tested offline. */
export type SupportBundleRequester = {
  request(path: string, init?: RequestInit): Promise<Response>;
};

const configApplyFailureCode = "CONFIG_APPLY_FAILED";
const maxSupportBundleBytes = 8 * 1024 * 1024;
const requestIdPattern =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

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
  const lockAcquired =
    readField(message, /\bsettingsLockAcquired=(true|false)\b/u) ?? "unknown";
  const revision =
    readField(message, /\bsettingsRevision=(\d{1,30})\b/u) ?? "unknown";
  return ` settingKey=${settingKey} settingsLockAcquired=${lockAcquired} settingsRevision=${revision}`;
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
