import {
  apiDownloadRequest,
  apiRequest,
  apiRequestValidated,
  type ApiDownloadResult,
} from "@/services/api";
import {
  parseConfigPackageImportReport,
  parseConfigVersionList,
} from "@/services/critical-api-parsers";
import type {
  ConfigPackageImportReport,
  ConfigPackageMappings,
  ConfigShadowDiff,
  ConfigValidationResult,
  ConfigVersion,
  ConfigVersionDiff,
} from "@/services/config-versions-types";

export type {
  ConfigPackageImportReport,
  ConfigPackageMappings,
  ConfigPackageReferenceKind,
  ConfigPackageResolutionItem,
  ConfigShadowDiff,
  ConfigValidationIssue,
  ConfigValidationResult,
  ConfigVersion,
  ConfigVersionDiff,
  ConfigVersionStatus,
} from "@/services/config-versions-types";

export function listConfigVersions(): Promise<readonly ConfigVersion[]> {
  return apiRequestValidated("/config-versions", parseConfigVersionList);
}

export function createConfigVersion(releaseNotes?: string): Promise<ConfigVersion> {
  const notes = releaseNotes?.trim() ?? "";
  return apiRequest("/config-versions", {
    method: "POST",
    body: JSON.stringify(notes.length > 0 ? { releaseNotes: notes } : {}),
  });
}

export function diffConfigVersions(
  versionId: string,
  againstId: string,
): Promise<ConfigVersionDiff> {
  return apiRequest(
    `/config-versions/${versionId}/diff?againstId=${encodeURIComponent(againstId)}`,
  );
}

export function validateConfigVersion(versionId: string): Promise<ConfigValidationResult> {
  return apiRequest(`/config-versions/${versionId}/validate`, { method: "POST" });
}

export function activateConfigVersion(versionId: string, reason: string): Promise<ConfigVersion> {
  return apiRequest(`/config-versions/${versionId}/activate`, {
    method: "POST",
    body: JSON.stringify({ reason }),
  });
}

export function rollbackConfigVersion(versionId: string, reason: string): Promise<ConfigVersion> {
  return apiRequest(`/config-versions/${versionId}/rollback`, {
    method: "POST",
    body: JSON.stringify({ reason }),
  });
}

export function shadowConfigVersion(versionId: string): Promise<ConfigShadowDiff> {
  return apiRequest(`/config-versions/${versionId}/shadow`, { method: "POST" });
}

/* Paket 2.9 (K4): config packages. */

/**
 * W3.31 (`BA-config-versioning-07`): the export needs a fresh identity proof. The
 * code travels in a header - a query string would be written to access logs and
 * browser history. A passkey step-up needs no code: the server consumes the
 * single-use marker it minted for this session and purpose.
 */
export function exportConfigPackage(
  versionId: string,
  includeEnvironmentBound: boolean,
  stepUpCode?: string,
): Promise<ApiDownloadResult> {
  const query = includeEnvironmentBound ? "?includeEnvironmentBound=true" : "";
  const code = stepUpCode?.trim() ?? "";
  return apiDownloadRequest(`/config-versions/${versionId}/export${query}`, {
    headers: code.length > 0 ? { "X-Step-Up-Code": code } : {},
  });
}

export type ConfigPackageImportInput = {
  readonly file: File;
  readonly mappings: ConfigPackageMappings;
  readonly applyEnvironmentBound: boolean;
  readonly confirmUnsigned: boolean;
  readonly releaseNotes?: string;
};

function configPackageForm(input: ConfigPackageImportInput): FormData {
  const body = new FormData();
  body.append("file", input.file);
  body.append("mappings", JSON.stringify(input.mappings));
  body.append("applyEnvironmentBound", String(input.applyEnvironmentBound));
  body.append("confirmUnsigned", String(input.confirmUnsigned));
  const notes = input.releaseNotes?.trim() ?? "";
  if (notes.length > 0) {
    body.append("releaseNotes", notes);
  }
  return body;
}

export function previewConfigPackageImport(
  input: ConfigPackageImportInput,
): Promise<ConfigPackageImportReport> {
  return apiRequestValidated("/config-versions/import/preview", parseConfigPackageImportReport, {
    method: "POST",
    body: configPackageForm(input),
  });
}

/**
 * W3.65 (`BA-config-versioning-13`): an import of a package this installation cannot
 * verify needs a fresh identity proof, exactly like the export that produced it. The
 * code travels in a header (never the query string, which is written to access logs).
 */
export function importConfigPackage(
  input: ConfigPackageImportInput,
  stepUpCode?: string,
): Promise<ConfigVersion> {
  const code = stepUpCode?.trim() ?? "";
  return apiRequest("/config-versions/import", {
    method: "POST",
    body: configPackageForm(input),
    headers: code.length > 0 ? { "X-Step-Up-Code": code } : {},
  });
}
