import { apiDownloadRequest, apiRequest, type ApiDownloadResult } from "@/services/api";

export const supportBundleExportScopes = ["configuration", "audit", "recent-logs"] as const;
export type SupportBundleExportScope = (typeof supportBundleExportScopes)[number];

export type SupportBundleExportRequest = {
  readonly id: string;
  readonly status: "PENDING_APPROVAL" | "APPROVED";
  readonly requestedByUserId: string;
  readonly approvedByUserId: string | null;
  readonly reason: string;
  readonly scope: readonly SupportBundleExportScope[];
  readonly createdAt: string;
  readonly expiresAt: string;
  readonly approvalExpiresAt: string | null;
};

export function listSupportBundleExportRequests(): Promise<readonly SupportBundleExportRequest[]> {
  return apiRequest("/support-bundle/requests");
}

export function requestSupportBundleExport(input: {
  readonly reason: string;
  readonly scope: readonly SupportBundleExportScope[];
  readonly code?: string;
}): Promise<SupportBundleExportRequest> {
  const code = input.code?.trim() ?? "";
  return apiRequest("/support-bundle/requests", {
    method: "POST",
    body: JSON.stringify({ reason: input.reason, scope: input.scope }),
    headers: code.length > 0 ? { "X-Step-Up-Code": code } : {},
  });
}

export function approveSupportBundleExport(input: {
  readonly requestId: string;
  readonly scope: readonly SupportBundleExportScope[];
  readonly code?: string;
}): Promise<SupportBundleExportRequest> {
  const code = input.code?.trim() ?? "";
  return apiRequest(
    `/support-bundle/requests/${encodeURIComponent(input.requestId)}/approve`,
    {
      method: "POST",
      body: JSON.stringify({ scope: input.scope }),
      headers: code.length > 0 ? { "X-Step-Up-Code": code } : {},
    },
  );
}

export function downloadApprovedSupportBundleExport(input: {
  readonly requestId: string;
  readonly code?: string;
}): Promise<ApiDownloadResult> {
  const code = input.code?.trim() ?? "";
  return apiDownloadRequest(
    `/support-bundle/requests/${encodeURIComponent(input.requestId)}/download`,
    {
      method: "POST",
      headers: code.length > 0 ? { "X-Step-Up-Code": code } : {},
    },
  );
}
