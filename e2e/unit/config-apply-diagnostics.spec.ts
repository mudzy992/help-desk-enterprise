import { expect, test } from "@playwright/test";
import JSZip from "jszip";
import {
  readConfigApplyDatabaseDiagnostics,
  readConfigApplyRequestId,
  readConfigApplyServerDiagnostics,
  readConfigApplySettingKey,
  summarizeConfigApplyDatabaseEvidence,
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

test("extracts a setting key only from a safe server diagnostic", () => {
  expect(
    readConfigApplySettingKey(
      "- event=apply_failed phase=settings settingKey=private.ticket.broadcast.enabled settingsLock=acquired",
    ),
  ).toBe("private.ticket.broadcast.enabled");
  expect(
    readConfigApplySettingKey("[server diagnostics unavailable]"),
  ).toBeNull();
  expect(readConfigApplySettingKey("settingKey=unknown")).toBeNull();
  expect(readConfigApplySettingKey("settingKey=key\\nsecret=value")).toBeNull();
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
  expect(summary).toContain("settingsLock=acquired settingsRevision=42");
  expect(summary).toContain("event=apply_failed phase=settings");
  expect(summary).toContain(
    "errorType=PrismaClientKnownRequestError code=P2002",
  );
  expect(summary).not.toContain("private-value");
  expect(summary).not.toContain("other.key");
  expect(summary).not.toContain("Unique constraint failed");
});

test("formats only safe database evidence for the collided setting key", () => {
  const summary = summarizeConfigApplyDatabaseEvidence({
    settingKey: "private.ticket.bulkActions.broadcast.requirePreview",
    setting: {
      createdAt: "2026-12-17T20:43:31.000Z",
      updatedAt: "2026-12-17T20:43:31.000Z",
    },
    changes: [
      {
        createdAt: "2026-12-17T20:43:31.000Z",
        requestId: "settings-cli:0b8f31e1-a840-4f30-9b99-6530fb73d11b",
        actorType: "user",
        actorSubject: "user-id-must-not-be-emitted",
        action: "create",
        writeSource: null,
      },
    ],
    recentConfigActivations: [
      {
        createdAt: "2026-12-17T20:43:20.000Z",
        requestId: "f7503813-9367-4573-88aa-8bece17d960e",
        actorUserId: "activation-actor-id",
        configVersion: 3610,
        configurationRevision: "3600",
        snapshotContainsSettingKey: true,
      },
    ],
    configActivationsNearLastSettingUpdate: [
      {
        createdAt: "2026-12-17T20:43:30.000Z",
        requestId: "settings-system:0b8f31e1-a840-4f30-9b99-6530fb73d11b",
        actorUserId: "last-update-actor-id",
        configVersion: 3611,
        configurationRevision: 3601,
        snapshotContainsSettingKey: true,
      },
    ],
    currentSettingsRevision: "3599",
  });

  expect(summary).toContain("row=present createdAt=2026-12-17T20:43:31.000Z");
  expect(summary).toContain("currentSettingsRevision=3599");
  expect(summary).toContain(
    "database configActivation at=2026-12-17T20:43:20.000Z requestId=f7503813-9367-4573-88aa-8bece17d960e",
  );
  expect(summary).not.toContain("activation-actor-id");
  expect(summary).toContain(
    "database configActivationNearLastSettingUpdate at=2026-12-17T20:43:30.000Z requestId=settings-system:0b8f31e1-a840-4f30-9b99-6530fb73d11b",
  );
  expect(summary).toContain(
    "configVersion=3611 configurationRevision=3601 snapshotContainsSettingKey=yes",
  );
  expect(summary).not.toContain("last-update-actor-id");
  expect(summary).toContain("action=create actorType=user source=cli");
  expect(summary).toContain(
    "requestId=settings-cli:0b8f31e1-a840-4f30-9b99-6530fb73d11b",
  );
  expect(summary).toContain("actorFingerprint=");
  expect(summary).not.toContain("user-id-must-not-be-emitted");
  expect(summary).not.toContain("setting-value");
});

test("does not query a database without the disposable-target attestation", async () => {
  const summary = await readConfigApplyDatabaseDiagnostics({
    databaseUrl: "postgres://user:password@127.0.0.1/test",
    settingKey: "private.ticket.broadcast.enabled",
    targetAttestation: {
      targetId: null,
      databaseFingerprint: null,
      databaseName: null,
    },
  });

  expect(summary).toBe(
    "[database diagnostics skipped: disposable target attestation unavailable]",
  );
  expect(summary).not.toContain("password");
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
