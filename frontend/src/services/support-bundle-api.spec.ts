import { beforeEach, describe, expect, it, vi } from "vitest";
import { apiRequest } from "@/services/api";
import {
  approveSupportBundleExport,
  requestSupportBundleExport,
} from "@/services/support-bundle-api";

vi.mock("@/services/api", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/services/api")>();
  return { ...actual, apiRequest: vi.fn() };
});

const auditSelection = {
  fromDate: "2026-10-01",
  throughDate: "2026-10-29",
  organizationalUnitId: "ou-north-1",
} as const;

describe("support-bundle audit selection API binding (W9.20)", () => {
  beforeEach(() => {
    vi.mocked(apiRequest).mockReset();
    vi.mocked(apiRequest).mockResolvedValue({} as never);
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
