import { beforeEach, describe, expect, it, vi } from "vitest";
import { apiRequest, apiRequestValidatedWithHeaders } from "@/services/api";
import {
  getSettingDependents,
  getSettingDependentsPreview,
  getSettingsRegistrySnapshot,
  readSettingsRevisionFromEtag,
  updateSetting,
  updateSettings,
} from "@/services/settings-api";

vi.mock("@/services/api", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/services/api")>();
  return { ...actual, apiRequest: vi.fn(), apiRequestValidatedWithHeaders: vi.fn() };
});

const request = vi.mocked(apiRequest);
const requestWithHeaders = vi.mocked(apiRequestValidatedWithHeaders);

/*
  W3.59 (`BA-settings-09`): "last write wins" is not a policy, it's the absence of
  one. These tests pin the wire contract that replaces it:

  - the registry read keeps its array body but now exposes the revision from the
    `ETag` header, which is what a save quotes back;
  - `PUT /settings` and `PUT /settings/batch` carry that revision as `If-Match`
    (and in the body, so the two must agree — the server refuses the pair if not);
  - the dependents preview returns an envelope with the token that binds the
    confirmed reset plan to the save.

  What is *not* asserted here is the server behaviour — refusing a stale write
  without touching a row, and telling the caller the current revision — which is
  covered by `settings-concurrency.spec.ts` and the PostgreSQL integration spec on
  the backend side.
*/
describe("settings API concurrency contract", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    request.mockResolvedValue({ updatedKeys: [], resetDependents: [] } as never);
  });

  it("reads the revision out of weak, strong and malformed ETags", () => {
    expect(readSettingsRevisionFromEtag('W/"settings-42"')).toBe(42);
    expect(readSettingsRevisionFromEtag('"settings-7"')).toBe(7);
    expect(readSettingsRevisionFromEtag('W/"42"')).toBe(42);
    expect(readSettingsRevisionFromEtag("   ")).toBeNull();
    expect(readSettingsRevisionFromEtag("W/" + '"settings-abc"')).toBeNull();
    expect(readSettingsRevisionFromEtag(null)).toBeNull();
  });

  it("exposes the registry body and its revision from the ETag header", async () => {
    requestWithHeaders.mockResolvedValue({
      data: [
        {
          key: "smtp.enabled",
          description: "Send mail",
          categoryId: "email",
          categoryPriority: 1,
          valueType: "boolean",
          visibility: "public",
          titleKey: "settings.registry.keys.smtp.enabled",
          helpKey: "settings.registry.help.smtp.enabled",
          isRequired: false,
          isSet: true,
          requires: [],
          value: true,
          defaultValue: false,
        },
      ],
      headers: new Headers({ etag: 'W/"settings-12"' }),
    });

    const snapshot = await getSettingsRegistrySnapshot();
    expect(requestWithHeaders).toHaveBeenCalledWith("/settings", expect.any(Function));
    expect(snapshot.entries).toHaveLength(1);
    expect(snapshot.revision).toBe(12);
  });

  it("reports a null revision when the ETag is missing instead of inventing one", async () => {
    requestWithHeaders.mockResolvedValue({ data: [], headers: new Headers() });
    await expect(getSettingsRegistrySnapshot()).resolves.toEqual({ entries: [], revision: null });
  });

  it("sends the revision as If-Match and keeps it in the body", async () => {
    await updateSetting({
      key: "smtp.enabled",
      value: false,
      reason: "cleanup",
      expectedRevision: 12,
    });

    const [path, init] = request.mock.calls[0] as [string, RequestInit];
    expect(path).toBe("/settings");
    expect(init.method).toBe("PUT");
    expect(init.headers).toEqual({ "If-Match": 'W/"settings-12"' });
    expect(JSON.parse(String(init.body))).toMatchObject({
      key: "smtp.enabled",
      value: false,
      reason: "cleanup",
      expectedRevision: 12,
    });
  });

  it("omits If-Match when the screen never learned a revision", async () => {
    await updateSetting({ key: "smtp.enabled", value: true, reason: "bootstrap" });
    const [, init] = request.mock.calls[0] as [string, RequestInit];
    expect(init.headers).toBeUndefined();
    expect(JSON.parse(String(init.body))).not.toHaveProperty("expectedRevision");
  });

  it("carries the preview token and the revision on a batch write", async () => {
    await updateSettings({
      entries: [{ key: "a", value: 1 }],
      reason: "batch",
      resetDependents: true,
      expectedRevision: 3,
      previewToken: "token-1",
    });

    const [path, init] = request.mock.calls[0] as [string, RequestInit];
    expect(path).toBe("/settings/batch");
    expect(init.headers).toEqual({ "If-Match": 'W/"settings-3"' });
    expect(JSON.parse(String(init.body))).toMatchObject({
      entries: [{ key: "a", value: 1 }],
      resetDependents: true,
      previewToken: "token-1",
      expectedRevision: 3,
    });
  });

  it("unwraps the dependents envelope for display-only callers", async () => {
    request.mockResolvedValue({
      items: [{ key: "smtp.host", value: null }],
      revision: 9,
      token: "preview-9",
    } as never);

    const preview = await getSettingDependentsPreview("smtp.enabled");
    expect(preview.revision).toBe(9);
    expect(preview.token).toBe("preview-9");
    expect(preview.items).toHaveLength(1);

    await expect(getSettingDependents("smtp.enabled")).resolves.toEqual([
      { key: "smtp.host", value: null },
    ]);
    expect(request.mock.calls[0]?.[0]).toBe("/settings/dependents?key=smtp.enabled");
  });
});
