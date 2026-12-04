// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ConfigPackageImport } from "@/components/config-versions/config-package-import";
import { ApiError } from "@/services/api";
import { importConfigPackage, previewConfigPackageImport } from "@/services/config-versions-api";
import type { ConfigPackageImportReport, ConfigVersion } from "@/services/config-versions-types";

vi.mock("react-i18next", () => ({
  useTranslation: () => ({
    t: (key: string, values?: Record<string, unknown>) => {
      if (key === "configVersions.package.sourceValue") return String(values?.environment);
      if (key === "errors.requestId") return `${key}:${String(values?.requestId)}`;
      return key;
    },
  }),
}));
vi.mock("@/components/auth/identity-confirm-dialog", () => ({
  IdentityConfirmDialog: ({
    open,
    title,
    onSubmit,
  }: {
    readonly open: boolean;
    readonly title: string;
    readonly onSubmit: (code: string) => Promise<void>;
  }) =>
    open ? (
      <div>
        <p>{title}</p>
        <button type="button" onClick={() => void onSubmit("123456")}>
          confirm-identity
        </button>
      </div>
    ) : null,
}));
vi.mock("@/services/config-versions-api", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/services/config-versions-api")>();
  return {
    ...actual,
    previewConfigPackageImport: vi.fn(),
    importConfigPackage: vi.fn(),
  };
});

const report = (sourceEnvironment: string): ConfigPackageImportReport => ({
  header: {
    appVersion: "1.0.0",
    sourceEnvironment,
    sourceVersion: 4,
    exportedAt: "2026-10-19T00:00:00.000Z",
    includesEnvironmentBound: true,
  },
  candidates: {},
  checksum: "checksum",
  signature: "valid",
  signatureKeyId: "primary",
  packageId: "3f2b8c1e-9a4d-4c77-8f10-2b6d5e7a9c01",
  replay: { alreadyImported: false, importedAt: null, importedByUserId: null },
  policy: {
    allowedSourceEnvironments: [],
    maxAgeDays: 0,
    signingKeysConfigured: true,
    signedPackageRequired: true,
    expiresAt: null,
  },
  items: [],
  settings: { applied: [], skippedEnvironmentBound: [], skippedUnknown: [] },
  created: { calendars: [], slaProfiles: [] },
  skipped: {},
  blockingCount: 0,
  canImport: true,
  blockers: [],
});

const importedVersion: ConfigVersion = {
  id: "version-4",
  version: 4,
  status: "DRAFT",
  releaseNotes: null,
  createdByUserId: null,
  activatedAt: null,
  createdAt: "2026-10-19T00:00:00.000Z",
  updatedAt: "2026-10-19T00:00:00.000Z",
  rollbackOfVersion: null,
};

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (reason: unknown) => void;
  const promise = new Promise<T>((done, fail) => {
    resolve = done;
    reject = fail;
  });
  return { promise, resolve, reject };
}

function selectPackage() {
  const input = screen.getByLabelText("configVersions.package.file") as HTMLInputElement;
  const file = new File(["{}"], "config.json", { type: "application/json" });
  fireEvent.change(input, { target: { files: [file] } });
  return file;
}

describe("ConfigPackageImport", () => {
  beforeEach(() => vi.clearAllMocks());
  afterEach(cleanup);

  it("keeps preview local and uses the workspace mutation runner only for import", async () => {
    vi.mocked(previewConfigPackageImport).mockResolvedValue(report("preview-source"));
    vi.mocked(importConfigPackage).mockResolvedValue(importedVersion);
    const runAction = vi.fn(async (operation: () => Promise<void>) => {
      await operation();
      return true;
    });
    const onImported = vi.fn();
    render(<ConfigPackageImport isBusy={false} runAction={runAction} onImported={onImported} />);

    selectPackage();
    fireEvent.click(screen.getByRole("button", { name: /configVersions.package.preview/ }));
    await screen.findByText("preview-source");
    expect(runAction).not.toHaveBeenCalled();

    const importButton = screen.getByRole("button", {
      name: "configVersions.package.import",
    }) as HTMLButtonElement;
    expect(importButton.disabled).toBe(false);
    fireEvent.click(importButton);

    await waitFor(() => expect(onImported).toHaveBeenCalledWith(importedVersion));
    expect(runAction).toHaveBeenCalledTimes(1);
  });

  it("renders only the latest result when preview answers arrive out of order", async () => {
    const stale = deferred<ConfigPackageImportReport>();
    const latest = deferred<ConfigPackageImportReport>();
    vi.mocked(previewConfigPackageImport)
      .mockReturnValueOnce(stale.promise)
      .mockReturnValueOnce(latest.promise);
    render(<ConfigPackageImport isBusy={false} runAction={vi.fn()} onImported={vi.fn()} />);

    selectPackage();
    const previewButton = screen.getByRole("button", {
      name: /configVersions.package.preview/,
    });
    fireEvent.click(previewButton);
    fireEvent.click(previewButton);

    await act(async () => {
      latest.resolve(report("latest-source"));
      await latest.promise;
    });
    expect(screen.getByText("latest-source")).toBeTruthy();

    await act(async () => {
      stale.resolve(report("stale-source"));
      await stale.promise;
    });
    expect(screen.queryByText("stale-source")).toBeNull();
    expect(screen.getByText("latest-source")).toBeTruthy();
  });

  it("invalidates a report when a preview-relevant option changes", async () => {
    vi.mocked(previewConfigPackageImport).mockResolvedValue(report("source"));
    render(<ConfigPackageImport isBusy={false} runAction={vi.fn()} onImported={vi.fn()} />);
    selectPackage();
    fireEvent.click(screen.getByRole("button", { name: /configVersions.package.preview/ }));
    await screen.findByText("source");

    const importButton = screen.getByRole("button", {
      name: "configVersions.package.import",
    }) as HTMLButtonElement;
    expect(importButton.disabled).toBe(false);
    fireEvent.click(screen.getByLabelText("configVersions.package.applyEnvironmentBound"));
    expect(importButton.disabled).toBe(true);
  });

  it("requires explicit confirmation before an unsigned package becomes importable", async () => {
    vi.mocked(previewConfigPackageImport).mockResolvedValue({
      ...report("unsigned-source"),
      signature: "unsigned",
      // W3.65: an installation without a key ring is the only one that can accept this.
      policy: {
        ...report("unsigned-source").policy,
        signingKeysConfigured: false,
        signedPackageRequired: false,
      },
    });
    render(<ConfigPackageImport isBusy={false} runAction={vi.fn()} onImported={vi.fn()} />);
    selectPackage();
    fireEvent.click(screen.getByRole("button", { name: /configVersions.package.preview/ }));
    await screen.findByText("unsigned-source");

    const importButton = screen.getByRole("button", {
      name: "configVersions.package.import",
    }) as HTMLButtonElement;
    expect(importButton.disabled).toBe(true);
    fireEvent.click(screen.getByLabelText("configVersions.package.confirmUnsigned"));
    expect(importButton.disabled).toBe(false);
  });

  it("refuses an unsigned package on an installation with a key ring (W3.65)", async () => {
    vi.mocked(previewConfigPackageImport).mockResolvedValue({
      ...report("unsigned-source"),
      signature: "unsigned",
      canImport: false,
      blockers: ["signature_required"],
      policy: {
        ...report("unsigned-source").policy,
        signingKeysConfigured: true,
        signedPackageRequired: true,
      },
    });
    render(<ConfigPackageImport isBusy={false} runAction={vi.fn()} onImported={vi.fn()} />);
    selectPackage();
    fireEvent.click(screen.getByRole("button", { name: /configVersions.package.preview/ }));
    await screen.findByText("unsigned-source");

    // No checkbox to tick, a hint about why, and the refusal is spelled out.
    expect(screen.queryByLabelText("configVersions.package.confirmUnsigned")).toBeNull();
    expect(screen.getByText("configVersions.package.signedRequiredHint")).toBeTruthy();
    expect(screen.getByText("configVersions.package.blockers.signature_required")).toBeTruthy();
    expect(
      (screen.getByRole("button", { name: "configVersions.package.import" }) as HTMLButtonElement)
        .disabled,
    ).toBe(true);
  });

  it("asks for a fresh identity proof before importing an unverifiable package (W3.65)", async () => {
    vi.mocked(previewConfigPackageImport).mockResolvedValue({
      ...report("unsigned-source"),
      signature: "unsigned",
      policy: {
        ...report("unsigned-source").policy,
        signingKeysConfigured: false,
        signedPackageRequired: false,
      },
    });
    vi.mocked(importConfigPackage).mockResolvedValue(importedVersion);
    const runAction = vi.fn(async (operation: () => Promise<void>) => {
      await operation();
      return true;
    });
    const onImported = vi.fn();
    render(<ConfigPackageImport isBusy={false} runAction={runAction} onImported={onImported} />);
    selectPackage();
    fireEvent.click(screen.getByRole("button", { name: /configVersions.package.preview/ }));
    await screen.findByText("unsigned-source");
    fireEvent.click(screen.getByLabelText("configVersions.package.confirmUnsigned"));
    fireEvent.click(screen.getByRole("button", { name: "configVersions.package.import" }));

    // Nothing is sent until the person proves who they are.
    expect(screen.getByText("configVersions.package.importConfirmTitle")).toBeTruthy();
    expect(importConfigPackage).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole("button", { name: "confirm-identity" }));

    await waitFor(() => expect(onImported).toHaveBeenCalledWith(importedVersion));
    expect(importConfigPackage).toHaveBeenCalledWith(expect.anything(), "123456");
  });

  it("shows a replayed package as refused instead of importable (W3.65)", async () => {
    vi.mocked(previewConfigPackageImport).mockResolvedValue({
      ...report("source"),
      canImport: false,
      blockers: ["replayed"],
      replay: {
        alreadyImported: true,
        importedAt: "2026-10-21T08:00:00.000Z",
        importedByUserId: "user-9",
      },
    });
    render(<ConfigPackageImport isBusy={false} runAction={vi.fn()} onImported={vi.fn()} />);
    selectPackage();
    fireEvent.click(screen.getByRole("button", { name: /configVersions.package.preview/ }));
    await screen.findByText("source");

    expect(screen.getByText("configVersions.package.replayedHint")).toBeTruthy();
    expect(screen.getByText("configVersions.package.blockers.replayed")).toBeTruthy();
    expect(
      (screen.getByRole("button", { name: "configVersions.package.import" }) as HTMLButtonElement)
        .disabled,
    ).toBe(true);
  });

  it("does not offer the unsigned checkbox for a package signed by an unknown key (W3.65)", async () => {
    vi.mocked(previewConfigPackageImport).mockResolvedValue({
      ...report("source"),
      signature: "unknown_key",
      signatureKeyId: "someone-else",
      canImport: false,
      blockers: ["signature_key_unknown"],
    });
    render(<ConfigPackageImport isBusy={false} runAction={vi.fn()} onImported={vi.fn()} />);
    selectPackage();
    fireEvent.click(screen.getByRole("button", { name: /configVersions.package.preview/ }));
    await screen.findByText("source");

    expect(screen.getByText("configVersions.package.signatureStates.unknown_key")).toBeTruthy();
    expect(screen.queryByLabelText("configVersions.package.confirmUnsigned")).toBeNull();
  });

  it("keeps the valid report when the workspace import runner reports failure", async () => {
    vi.mocked(previewConfigPackageImport).mockResolvedValue(report("source"));
    vi.mocked(importConfigPackage).mockRejectedValue(new Error("import failed"));
    const runAction = vi.fn(async (operation: () => Promise<void>) => {
      try {
        await operation();
        return true;
      } catch {
        return false;
      }
    });
    const onImported = vi.fn();
    render(<ConfigPackageImport isBusy={false} runAction={runAction} onImported={onImported} />);
    selectPackage();
    fireEvent.click(screen.getByRole("button", { name: /configVersions.package.preview/ }));
    await screen.findByText("source");
    fireEvent.click(screen.getByRole("button", { name: "configVersions.package.import" }));

    await waitFor(() => expect(runAction).toHaveBeenCalledTimes(1));
    expect(onImported).not.toHaveBeenCalled();
    expect(screen.getByText("source")).toBeTruthy();
  });

  it("rejects an oversized file before preview", () => {
    render(<ConfigPackageImport isBusy={false} runAction={vi.fn()} onImported={vi.fn()} />);
    const input = screen.getByLabelText("configVersions.package.file");
    const oversized = new File([new Uint8Array(5 * 1024 * 1024 + 1)], "large.json");
    fireEvent.change(input, { target: { files: [oversized] } });

    expect(screen.getByText("configVersions.errorPackageTooLarge")).toBeTruthy();
    expect(
      (
        screen.getByRole("button", {
          name: /configVersions.package.preview/,
        }) as HTMLButtonElement
      ).disabled,
    ).toBe(true);
    expect(previewConfigPackageImport).not.toHaveBeenCalled();
  });

  it("maps preview errors locally with their request id and leaves import disabled", async () => {
    vi.mocked(previewConfigPackageImport).mockRejectedValue(
      new ApiError(400, "CONFIG_PACKAGE_INVALID", "invalid", "preview-request"),
    );
    const runAction = vi.fn();
    render(<ConfigPackageImport isBusy={false} runAction={runAction} onImported={vi.fn()} />);
    selectPackage();
    fireEvent.click(screen.getByRole("button", { name: /configVersions.package.preview/ }));

    await screen.findByText("configVersions.errorPackageInvalid");
    expect(screen.getByText("errors.requestId:preview-request")).toBeTruthy();
    expect(runAction).not.toHaveBeenCalled();
    expect(screen.queryByRole("button", { name: "configVersions.package.import" })).toBeNull();
  });
});
