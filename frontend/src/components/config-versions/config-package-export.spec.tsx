// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ConfigPackageExport } from "@/components/config-versions/config-package-export";
import { exportConfigPackage } from "@/services/config-versions-api";
import type { ConfigVersion } from "@/services/config-versions-types";
import { ApiError } from "@/services/api";

/*
 * W3.31 (`BA-config-versioning-07`): a package carries this installation's private
 * settings, so the download is no longer a plain click. The dialog comes first, the
 * code it collects travels with the request, and a passkey step-up sends none —
 * the server consumes the single-use marker for the `config-export` purpose.
 */
vi.mock("react-i18next", () => ({
  useTranslation: () => ({
    t: (key: string) => key,
  }),
}));
vi.mock("@/services/config-versions-api", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/services/config-versions-api")>();
  return { ...actual, exportConfigPackage: vi.fn() };
});
vi.mock("@/lib/download/trigger-blob-download", () => ({
  triggerBlobDownload: vi.fn(),
}));
// The dialog has its own spec (it needs WebAuthn); here it only has to hand the code
// back the way the real one does.
vi.mock("@/components/auth/identity-confirm-dialog", () => ({
  IdentityConfirmDialog: ({
    open,
    passkeyPurpose,
    onSubmit,
  }: {
    open: boolean;
    passkeyPurpose: string;
    onSubmit: (code?: string) => Promise<void>;
  }) =>
    open ? (
      <div data-testid="identity-confirm" data-purpose={passkeyPurpose}>
        <button type="button" onClick={() => void onSubmit("123456")}>
          submit-code
        </button>
        <button type="button" onClick={() => void onSubmit(undefined)}>
          submit-passkey
        </button>
      </div>
    ) : null,
}));

const version = {
  id: "version-7",
  version: 7,
} as unknown as ConfigVersion;

describe("ConfigPackageExport", () => {
  beforeEach(() => {
    vi.mocked(exportConfigPackage).mockResolvedValue({
      blob: new Blob(["{}"]),
      fileName: "helpdesk-config-v7-local.json",
    });
  });

  afterEach(() => {
    cleanup();
    vi.clearAllMocks();
  });

  it("asks for a fresh identity proof before downloading anything", () => {
    render(<ConfigPackageExport version={version} isBusy={false} onError={vi.fn()} />);

    expect(screen.queryByTestId("identity-confirm")).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: /export/i }));

    const dialog = screen.getByTestId("identity-confirm");
    expect(dialog.getAttribute("data-purpose")).toBe("config-export");
    // Nothing left the building yet.
    expect(exportConfigPackage).not.toHaveBeenCalled();
  });

  it("sends the collected code with the request", async () => {
    render(<ConfigPackageExport version={version} isBusy={false} onError={vi.fn()} />);
    fireEvent.click(screen.getByRole("button", { name: /export/i }));
    fireEvent.click(screen.getByRole("button", { name: "submit-code" }));

    await waitFor(() =>
      expect(exportConfigPackage).toHaveBeenCalledWith("version-7", false, "123456"),
    );
  });

  it("keeps a wrong code in the dialog and reports every other refusal to the caller", async () => {
    const onError = vi.fn();
    vi.mocked(exportConfigPackage).mockRejectedValueOnce(new ApiError(403, "FORBIDDEN", "no"));
    render(<ConfigPackageExport version={version} isBusy={false} onError={onError} />);
    fireEvent.click(screen.getByRole("button", { name: /export/i }));
    fireEvent.click(screen.getByRole("button", { name: "submit-code" }));

    await waitFor(() => expect(onError).toHaveBeenCalledTimes(1));
    // The dialog closes: there is nothing the operator can retype to fix a 403.
    expect(screen.queryByTestId("identity-confirm")).toBeNull();
  });

  it("sends no code after a passkey step-up, and honours the environment-bound switch", async () => {
    render(<ConfigPackageExport version={version} isBusy={false} onError={vi.fn()} />);
    fireEvent.click(screen.getByRole("checkbox"));
    fireEvent.click(screen.getByRole("button", { name: /export/i }));
    fireEvent.click(screen.getByRole("button", { name: "submit-passkey" }));

    await waitFor(() =>
      expect(exportConfigPackage).toHaveBeenCalledWith("version-7", true, undefined),
    );
  });
});
