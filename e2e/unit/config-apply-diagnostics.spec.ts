import { expect, test } from "@playwright/test";
import JSZip from "jszip";
import {
  readConfigApplyRequestId,
  readConfigApplyServerDiagnostics,
  summarizeConfigApplyLogEntries,
} from "../helpers/config-apply-diagnostics";

const requestId = "47ebb253-d8c8-4497-849b-5f81e01932f7";

function logEntry(id: string, message: string): string {
  return JSON.stringify({
    timestamp: "2026-12-17T20:24:25.548Z",
    level: "error",
    context: "ConfigVersionApply",
    requestId: id,
    message,
  });
}

test("reads only the CONFIG_APPLY_FAILED request ID from the response body", () => {
  expect(
    readConfigApplyRequestId(
      JSON.stringify({ code: "CONFIG_APPLY_FAILED", requestId }),
    ),
  ).toBe(requestId);
  expect(
    readConfigApplyRequestId(
      JSON.stringify({ code: "CONFIG_STALE", requestId }),
    ),
  ).toBeNull();
  expect(readConfigApplyRequestId("{not json}")).toBeNull();
});

test("summarizes only matching config-apply and retry events without raw log text", () => {
  const logs = [
    logEntry(
      requestId,
      `requestId=${requestId} config_settings_key_conflict retry=1 settingKey=public.branding.appName settingsLockAcquired=true settingsRevision=42`,
    ),
    logEntry(
      requestId,
      `requestId=${requestId} config_version_apply_failed phase=settings settingKey=public.branding.appName settingsLockAcquired=true settingsRevision=42\nPrismaClientKnownRequestError: Unique constraint failed on the fields: (key) code=P2002\nprivate-value=must-not-be-emitted`,
    ),
    logEntry(
      "dc1be705-9f80-4c37-977a-0b346e06ed69",
      `requestId=dc1be705-9f80-4c37-977a-0b346e06ed69 config_version_apply_failed phase=settings settingKey=other.key settingsLockAcquired=false settingsRevision=43\nError: unrelated code=P2002`,
    ),
    "not-json",
  ].join("\n");

  const summary = summarizeConfigApplyLogEntries(logs, requestId);
  expect(summary).toContain("event=retry attempt=1");
  expect(summary).toContain("settingKey=public.branding.appName");
  expect(summary).toContain("settingsLockAcquired=true settingsRevision=42");
  expect(summary).toContain("event=apply_failed phase=settings");
  expect(summary).toContain(
    "errorType=PrismaClientKnownRequestError code=P2002",
  );
  expect(summary).not.toContain("private-value");
  expect(summary).not.toContain("other.key");
  expect(summary).not.toContain("Unique constraint failed");
});

test("extracts recent logs in memory and never returns other support-bundle parts", async () => {
  const zip = new JSZip();
  zip.file(
    "recent-logs.jsonl",
    logEntry(
      requestId,
      `requestId=${requestId} config_version_apply_failed phase=settings settingKey=private.observability.test settingsLockAcquired=true settingsRevision=12\nPrismaClientKnownRequestError: code=P2002`,
    ),
  );
  zip.file("config-snapshot.json", '{"secretValue":"must-not-be-emitted"}');
  zip.file("audit-export.json", '{"actor":"must-not-be-emitted"}');
  const archive = await zip.generateAsync({ type: "nodebuffer" });
  let requestedPath = "";
  const requester = {
    request: async (path: string) => {
      requestedPath = path;
      return new Response(new Uint8Array(archive), { status: 200 });
    },
  };

  const summary = await readConfigApplyServerDiagnostics(requester, requestId);

  expect(requestedPath).toBe("/support-bundle");
  expect(summary).toContain("event=apply_failed");
  expect(summary).toContain("settingKey=private.observability.test");
  expect(summary).not.toContain("secretValue");
  expect(summary).not.toContain("must-not-be-emitted");
});

test("reports only the HTTP status when support-bundle export is unavailable", async () => {
  const requester = {
    request: async () =>
      new Response("sensitive response body", { status: 503 }),
  };

  const summary = await readConfigApplyServerDiagnostics(requester, requestId);

  expect(summary).toBe(
    "[server diagnostics unavailable: support bundle HTTP 503]",
  );
  expect(summary).not.toContain("sensitive response body");
});
