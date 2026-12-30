import { beforeEach, describe, expect, it, vi } from "vitest";
import { apiDownloadRequest, apiRequest } from "@/services/api";
import {
  approveSupportBundleExport,
  downloadApprovedSupportBundleExport,
  listSupportBundleExportRequests,
  requestSupportBundleExport,
} from "@/services/support-bundle-api";

vi.mock("@/services/api", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/services/api")>();
  return { ...actual, apiDownloadRequest: vi.fn(), apiRequest: vi.fn() };
});

const auditSelection = {
  fromDate: "2026-10-01",
  throughDate: "2026-10-29",
  organizationalUnitId: "ou-north-1",
} as const;

describe("support-bundle audit selection API binding (W9.20)", () => {
  beforeEach(() => {
    vi.mocked(apiDownloadRequest).mockReset();
    vi.mocked(apiDownloadRequest).mockResolvedValue({ blob: new Blob(), fileName: null });
    vi.mocked(apiRequest).mockReset();
    vi.mocked(apiRequest).mockResolvedValue({} as never);
  });

  it("keeps prefetch/list on GET and makes request, approval, and export explicit POSTs", async () => {
    await listSupportBundleExportRequests();
    expect(apiRequest).toHaveBeenNthCalledWith(1, "/support-bundle/requests");

    await requestSupportBundleExport({
      reason: "Investigate a production outage",
      scope: ["configuration"],
    });
    expect(apiRequest).toHaveBeenNthCalledWith(
      2,
      "/support-bundle/requests",
      expect.objectContaining({ method: "POST" }),
    );

    await approveSupportBundleExport({
      requestId: "4a7e8921-e31d-4c03-9360-3c1f65d64650",
      scope: ["configuration"],
    });
    expect(apiRequest).toHaveBeenNthCalledWith(
      3,
      "/support-bundle/requests/4a7e8921-e31d-4c03-9360-3c1f65d64650/approve",
      expect.objectContaining({ method: "POST" }),
    );

    await downloadApprovedSupportBundleExport({
      requestId: "4a7e8921-e31d-4c03-9360-3c1f65d64650",
    });
    expect(apiDownloadRequest).toHaveBeenCalledWith(
      "/support-bundle/requests/4a7e8921-e31d-4c03-9360-3c1f65d64650/download",
      { method: "POST", headers: {} },
    );
  });

  it("sends the selected UTC dates and OU with the original export request", async () => {
    await requestSupportBundleExport({
      reason: "Investigate a production outage",
      scope: ["audit", "configuration"],
      auditSelection,
      code: " 123456 ",
    });

    expect(apiRequest).toHaveBeenCalledWith("/support-bundle/requests", {
      method: "POST",
      body: JSON.stringify({
        reason: "Investigate a production outage",
        scope: ["audit", "configuration"],
        auditSelection,
      }),
      headers: { "X-Step-Up-Code": "123456" },
    });
  });

  it("sends the identical stored selection when the second SuperAdmin approves", async () => {
    await approveSupportBundleExport({
      requestId: "4a7e8921-e31d-4c03-9360-3c1f65d64650",
      scope: ["audit", "configuration"],
      auditSelection,
      code: "654321",
    });

    expect(apiRequest).toHaveBeenCalledWith(
      "/support-bundle/requests/4a7e8921-e31d-4c03-9360-3c1f65d64650/approve",
      {
        method: "POST",
        body: JSON.stringify({
          scope: ["audit", "configuration"],
          auditSelection,
        }),
        headers: { "X-Step-Up-Code": "654321" },
      },
    );
  });
});
