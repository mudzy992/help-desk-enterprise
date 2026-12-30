export const knownAuditMetadataValues: Readonly<Record<string, readonly string[]>> = {
  membership: ["added", "removed"],
  severity: ["INFO", "WARNING", "CRITICAL"],
  decision: ["SUPER_ADMIN_ALLOWED"],
  permissionMatchMode: ["any", "all"],
  status: ["must_change"],
  directoryKind: ["entra", "ldaps"],
  provider: ["local", "entra", "legacy"],
  channel: ["email", "teams", "EMAIL", "PAPER", "PORTAL", "IN_PERSON"],
  // closeout: codes the backend writes into these fields today.
  // Incident statuses travel in `from` / `to` of `status.incident.*` events.
  from: ["INVESTIGATING", "IDENTIFIED", "MONITORING", "RESOLVED"],
  to: ["INVESTIGATING", "IDENTIFIED", "MONITORING", "RESOLVED"],
  // W3.49: why a personal-data export delivery did not finish.
  // W9.21: support-bundle generation and delivery use the same closed codes.
  reason: [
    "admin_reset",
    "fallback_reassigned",
    "DIRECTORY_ACCOUNT_NOT_LOCAL",
    "client_aborted",
    "decrypt_failed",
    "read_failed",
    "file_missing",
    "generation_failed",
    "generation_timed_out",
    "state_transition_failed",
    "download_stream_failed",
    "download_timed_out",
    "download_audit_failed",
  ],
  // W9.20/W9.21: support-bundle scope is a closed set, not free text.
  scope: ["configuration", "audit", "recent-logs"],
  source: ["manual_directory_catalog"],
  via: ["admin", "server", "rekey-asset-licenses", "seed-default-role-permissions"],
  format: ["csv", "json", "xlsx"],
  // W7.107: the PDF beacon names the browser as the renderer and says that no
  // server-side copy exists, so neither word can drift into a claim of export.
  renderer: ["client"],
  artifactStored: ["false"],
  // W7.102/W7.108: every pack says whether it reads events or the state at now.
  windowMode: ["event-time", "snapshot-time", "mixed"],
  // W1.5: a CLI run declares its target environment and whether it finished.
  environment: ["development", "staging", "production"],
  mode: ["apply"],
  outcome: ["started", "completed"],
  // W7.30: problem metadata carries the matrix codes; they are a closed vocabulary.
  priority: ["LOW", "MEDIUM", "HIGH", "CRITICAL"],
  urgency: ["LOW", "MEDIUM", "HIGH", "CRITICAL"],
  impact: ["LOW", "MEDIUM", "HIGH", "CRITICAL"],
};
