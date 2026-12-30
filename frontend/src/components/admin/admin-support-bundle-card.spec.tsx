// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { AdminSupportBundleCard } from "@/components/admin/admin-support-bundle-card";
import {
  approveSupportBundleExport,
  downloadApprovedSupportBundleExport,
  listSupportBundleExportRequests,
  requestSupportBundleExport,
  type SupportBundleExportRequest,
} from "@/services/support-bundle-api";
import { listOrganizationalUnitTree } from "@/services/organizational-units-api";
import { triggerBlobDownload } from "@/lib/download/trigger-blob-download";

vi.mock("react-i18next", () => ({
  useTranslation: () => ({ t: (key: string) => key }),
}));
vi.mock("@/components/auth/identity-confirm-dialog", () => ({
  IdentityConfirmDialog: ({
    open,
    title,
    passkeyPurpose,
    onSubmit,
  }: {
    readonly open: boolean;
    readonly title: string;
    readonly passkeyPurpose: string;
    readonly onSubmit: (code?: string) => Promise<void>;
  }) =>
    open ? (
      <div data-testid="support-step-up" data-purpose={passkeyPurpose}>
        <p>{title}</p>
        <button type="button" onClick={() => void onSubmit("123456")}>
          Confirm with code
        </button>
      </div>
    ) : null,
}));
vi.mock("@/services/support-bundle-api", () => ({
  supportBundleExportScopes: ["configuration", "audit", "recent-logs"],
  listSupportBundleExportRequests: vi.fn(),
  requestSupportBundleExport: vi.fn(),
  approveSupportBundleExport: vi.fn(),
  downloadApprovedSupportBundleExport: vi.fn(),
}));
vi.mock("@/services/organizational-units-api", () => ({
  listOrganizationalUnitTree: vi.fn(),
}));
vi.mock("@/lib/download/trigger-blob-download", () => ({
  triggerBlobDownload: vi.fn(),
}));

const pendingRequest: SupportBundleExportRequest = {
  id: "4a7e8921-e31d-4c03-9360-3c1f65d64650",
  status: "PENDING_APPROVAL",
  requestedByUserId: "requester-1",
  approvedByUserId: null,
  reason: "Investigate the production outage",
  scope: ["audit", "configuration"],
  auditSelection: {
    fromDate: "2026-10-01",
    throughDate: "2026-10-29",
    organizationalUnitId: "ou-1",
  },
  createdAt: "2026-10-29T10:00:00.000Z",
  expiresAt: "2026-10-29T10:10:00.000Z",
  approvalExpiresAt: null,
};
const approvedRequest: SupportBundleExportRequest = {
  ...pendingRequest,
  status: "APPROVED",
  approvedByUserId: "approver-2",
  approvalExpiresAt: "2026-10-29T10:05:00.000Z",
};
const ignoreError = (): void => undefined;

function renderCard(input: {
  readonly currentUserId: string;
  readonly onError?: (error: unknown) => void;
}) {
  return render(
    <AdminSupportBundleCard
      canGenerate
      isBusy={false}
      currentUserId={input.currentUserId}
      onError={input.onError ?? ignoreError}
    />,
  );
}

describe("AdminSupportBundleCard controlled export flow", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    vi.mocked(listSupportBundleExportRequests).mockResolvedValue([]);
    vi.mocked(listOrganizationalUnitTree).mockResolvedValue([
      { id: "ou-1", name: "North Unit", ouPath: "/north", children: [] },
    ]);
  });
  afterEach(cleanup);

  it("loads and refreshes the request list without requesting, approving, or exporting", async () => {
    renderCard({ currentUserId: "requester-1" });

    await waitFor(() => expect(listSupportBundleExportRequests).toHaveBeenCalledTimes(1));
    expect(requestSupportBundleExport).not.toHaveBeenCalled();
    expect(approveSupportBundleExport).not.toHaveBeenCalled();
    expect(downloadApprovedSupportBundleExport).not.toHaveBeenCalled();

    fireEvent.click(screen.getByRole("button", { name: "admin.ops.supportRequestsRefresh" }));
    await waitFor(() => expect(listSupportBundleExportRequests).toHaveBeenCalledTimes(2));
    expect(requestSupportBundleExport).not.toHaveBeenCalled();
    expect(approveSupportBundleExport).not.toHaveBeenCalled();
    expect(downloadApprovedSupportBundleExport).not.toHaveBeenCalled();
  });

  it("requires a reason and selected scope, then uses the request-specific identity purpose", async () => {
    vi.mocked(listSupportBundleExportRequests)
      .mockResolvedValueOnce([])
      .mockResolvedValueOnce([pendingRequest]);
    vi.mocked(requestSupportBundleExport).mockResolvedValue(pendingRequest);
    renderCard({ currentUserId: "requester-1" });

    const reason = await screen.findByLabelText("admin.ops.supportReasonLabel");
    fireEvent.change(reason, { target: { value: "Investigate the production outage" } });
    fireEvent.click(screen.getByLabelText("admin.ops.supportScopeAudit"));
    fireEvent.click(screen.getByLabelText("admin.ops.supportScopeConfiguration"));
    const fromDate = (await screen.findByLabelText(
      "admin.ops.supportAuditFromDate",
    )) as HTMLInputElement;
    const throughDate = screen.getByLabelText(
      "admin.ops.supportAuditThroughDate",
    ) as HTMLInputElement;
    const unit = screen.getByLabelText("admin.ops.supportAuditOrganizationalUnit");
    await waitFor(() => expect(screen.getByRole("option", { name: "/north" })).toBeTruthy());
    fireEvent.change(unit, { target: { value: "ou-1" } });
    const expectedAuditSelection = {
      fromDate: fromDate.value,
      throughDate: throughDate.value,
      organizationalUnitId: "ou-1",
    };
    fireEvent.click(screen.getByRole("button", { name: "admin.ops.supportRequestSubmit" }));

    expect(screen.getByTestId("support-step-up").getAttribute("data-purpose")).toBe(
      "support-bundle-export-request",
    );
    fireEvent.click(screen.getByRole("button", { name: "Confirm with code" }));

    await waitFor(() =>
      expect(requestSupportBundleExport).toHaveBeenCalledWith({
        reason: "Investigate the production outage",
        scope: ["audit", "configuration"],
        auditSelection: expectedAuditSelection,
        code: "123456",
      }),
    );
    expect(await screen.findByText("Investigate the production outage")).toBeTruthy();
    expect(screen.getByText("admin.ops.supportAuditSelectionSummary")).toBeTruthy();
    expect(screen.getByText("admin.ops.supportWaitingForApproval")).toBeTruthy();
  });

  it("requires a second distinct-approval identity purpose and approves only the displayed scope", async () => {
    vi.mocked(listSupportBundleExportRequests)
      .mockResolvedValueOnce([pendingRequest])
      .mockResolvedValueOnce([approvedRequest]);
    vi.mocked(approveSupportBundleExport).mockResolvedValue(approvedRequest);
    renderCard({ currentUserId: "approver-2" });

    await screen.findByText(pendingRequest.reason);
    expect(screen.getByText("admin.ops.supportAuditSelectionSummary")).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "admin.ops.supportApprove" }));
    expect(screen.getByTestId("support-step-up").getAttribute("data-purpose")).toBe(
      "support-bundle-export-approval",
    );
    fireEvent.click(screen.getByRole("button", { name: "Confirm with code" }));

    await waitFor(() =>
      expect(approveSupportBundleExport).toHaveBeenCalledWith({
        requestId: pendingRequest.id,
        scope: pendingRequest.scope,
        auditSelection: pendingRequest.auditSelection,
        code: "123456",
      }),
    );
    expect(await screen.findByText("admin.ops.supportStatusApproved")).toBeTruthy();
    expect(screen.getByText("admin.ops.supportWaitingForDownload")).toBeTruthy();
  });

  it("requires a fresh requester identity purpose before one-time download", async () => {
    vi.mocked(listSupportBundleExportRequests).mockResolvedValue([approvedRequest]);
    vi.mocked(downloadApprovedSupportBundleExport).mockResolvedValue({
      blob: new Blob(["zip"]),
      fileName: "approved.zip",
    });
    renderCard({ currentUserId: "requester-1" });

    await screen.findByText(approvedRequest.reason);
    fireEvent.click(screen.getByRole("button", { name: "admin.ops.supportDownload" }));
    expect(screen.getByTestId("support-step-up").getAttribute("data-purpose")).toBe(
      "support-bundle-export-download",
    );
    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: "Confirm with code" }));
    });

    await waitFor(() =>
      expect(downloadApprovedSupportBundleExport).toHaveBeenCalledWith({
        requestId: approvedRequest.id,
        code: "123456",
      }),
    );
    expect(triggerBlobDownload).toHaveBeenCalledWith(expect.any(Blob), "approved.zip");
  });
});
