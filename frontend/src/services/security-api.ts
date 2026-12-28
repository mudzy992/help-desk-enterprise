import type {
  AuthenticationResponseJSON,
  PublicKeyCredentialRequestOptionsJSON,
} from "@simplewebauthn/browser";
import { apiRequest } from "@/services/api";

/**
 * Paket 5.4.0-d/e: the security module — login rate limits, the aggregated
 * login-security counters and the bulk password reset. All three are
 * SUPER_ADMIN endpoints; the last two need a proof of identity that is either
 * a current TOTP code or a fresh passkey step-up marker for the action's own
 * purpose (a marker from another action is never accepted).
 */

export const identityStepUpPurpose = {
  /** Privacy and other generic sensitive actions. */
  identity: "identity-confirmation",
  rateLimits: "rate-limits-change",
  bulkPasswordReset: "bulk-password-reset",
  /**
   * W3.31 (`BA-config-versioning-07`): a config package carries this
   * installation's private settings, so downloading one asks for the same proof of
   * identity as the other privileged actions.
   */
  configExport: "config-export",
  /**
   * W3.65 (`BA-config-versioning-13`): importing a package whose signature this
   * installation cannot verify. The import is allowed when there is no key ring, but
   * the person who accepts the file proves who they are first.
   */
  configImport: "config-import",
  supportBundleRequest: "support-bundle-export-request",
  supportBundleApproval: "support-bundle-export-approval",
  supportBundleDownload: "support-bundle-export-download",
} as const;

export type IdentityStepUpPurpose =
  (typeof identityStepUpPurpose)[keyof typeof identityStepUpPurpose];

export type SecurityRateLimitConfig = {
  readonly accountWindowSeconds: number;
  readonly accountDelayStartsAfterFailures: number;
  readonly accountDelayBaseMilliseconds: number;
  readonly accountDelayMaxMilliseconds: number;
  readonly ipMaxFailures: number;
  readonly ipWindowSeconds: number;
  readonly otherMaxFailures: number;
  readonly otherWindowSeconds: number;
};

export type SecurityRateLimitBounds = Readonly<
  Record<keyof SecurityRateLimitConfig, { readonly min: number; readonly max: number }>
>;

export type SecurityRateLimitSnapshot = {
  readonly config: SecurityRateLimitConfig;
  readonly bounds: SecurityRateLimitBounds;
};

export function getSecurityRateLimits(): Promise<SecurityRateLimitSnapshot> {
  return apiRequest("/security/rate-limits");
}

export function updateSecurityRateLimits(input: {
  readonly config: SecurityRateLimitConfig;
  readonly reason: string;
  readonly code?: string;
}): Promise<SecurityRateLimitSnapshot> {
  return apiRequest("/security/rate-limits", {
    method: "PUT",
    body: JSON.stringify(input),
  });
}

export type LoginSecurityMetricEvent =
  | "login-429"
  | "login-account-delays"
  | "mfa-failures"
  | "hibp-skipped"
  // 5.4.1 (M3): the challenge counters the server keeps next to the four above.
  // The card draws the first four; these two are read from the endpoint.
  | "captcha-skipped"
  | "captcha-failed"
  // W2.65 (`BA-security-10`): a session spent its step-up ceremony budget.
  | "step-up-throttled"
  // W2.66 (`BA-security-11`): a bulk reset target failed to block, lost its
  // accelerator, or could not have its cached contexts invalidated.
  | "bulk-reset-failures";

export type LoginSecurityMetricSeries = {
  readonly total: number;
  readonly peakPerMinute: number;
  readonly points: readonly { readonly at: string; readonly count: number }[];
};

export type LoginSecurityMetricsSnapshot = {
  readonly generatedAt: string;
  readonly windowSeconds: number;
  readonly metrics: Readonly<Record<LoginSecurityMetricEvent, LoginSecurityMetricSeries>>;
};

export function getLoginSecurityMetrics(): Promise<LoginSecurityMetricsSnapshot> {
  return apiRequest("/security/metrics/last-hour");
}

/**
 * Paket 5.4.2 (stavka 4): the export's state for the metrics card. Counters,
 * times and the last error code only - never the address, the secret or a body.
 */
export type AuditWebhookCounter = string;

export type SecurityAuditWebhookStatus = {
  readonly state: "disabled" | "ok" | "failing";
  readonly pendingSince: string | null;
  readonly pendingMinutes: number | null;
  /**
   * W3.86 (`BA-security-audit-webhook-11`): cumulative counters arrive as decimal
   * **strings**. The backend keeps them in BIGINT, and a JSON number silently
   * changes a value past 2^53 - a total that quietly reports a different number
   * than the database holds is worse than one that overflows. Display them as-is;
   * never `Number()` a total.
   */
  readonly sentTotal: AuditWebhookCounter;
  readonly failedTotal: AuditWebhookCounter;
  readonly droppedTotal: AuditWebhookCounter;
  readonly lastSuccessAt: string | null;
  readonly lastErrorCode: string | null;
  readonly generatedAt: string;
};

export function getAuditWebhookStatus(): Promise<SecurityAuditWebhookStatus> {
  return apiRequest("/security/metrics/audit-webhook");
}

/**
 * W2.24 (`BA-security-03`): the durable privileged trail. A privileged change
 * (rate-limit retune, bulk password reset, account-security event) whose audit
 * entry could not be written yet is kept as an intent and replayed. `degraded`
 * means such an intent is older than five minutes or was dead-lettered — the
 * record is not lost, but it is not written yet either.
 */
export type SecurityPrivilegedAuditHealth = {
  readonly status: "ok" | "degraded";
  readonly pending: number;
  readonly processing: number;
  readonly deadLetter: number;
  readonly oldestPendingAgeMs: number;
  readonly stale: boolean;
};

export function getPrivilegedAuditHealth(): Promise<SecurityPrivilegedAuditHealth> {
  return apiRequest("/security/metrics/privileged-audit");
}

/**
 * W2.23 (`BA-security-02`): the run reports its own terminal state. `PARTIAL`
 * arrives with HTTP 202 and means "run it again" — it is never a finished run,
 * even though `failedUsers` may be 0 (every target blocked durably, only the
 * Redis accelerator still pending).
 */
export type BulkPasswordResetResult = {
  readonly eligibleUsers: number;
  readonly changedUsers: number;
  readonly revokedSessions: number;
  /** Accounts whose durable block could not be committed — still usable. */
  readonly failedUsers: number;
  /** Accounts already blocked whose accelerator is still pending. */
  readonly pendingUsers: number;
  readonly status: "COMPLETE" | "PARTIAL";
};

export function bulkPasswordReset(input?: {
  readonly code?: string;
}): Promise<BulkPasswordResetResult> {
  return apiRequest("/security/bulk-password-reset", {
    method: "POST",
    body: JSON.stringify(input ?? {}),
  });
}

/**
 * Step-up for a sensitive action: the server returns WebAuthn request options
 * bound to the caller's session and the given purpose; the verification stores
 * a single-use marker that the action then consumes instead of a TOTP code.
 */
export function startIdentityStepUp(
  purpose: IdentityStepUpPurpose,
): Promise<{ options: PublicKeyCredentialRequestOptionsJSON }> {
  return apiRequest("/security/identity/passkey/start", {
    method: "POST",
    body: JSON.stringify({ purpose }),
  });
}

export function completeIdentityStepUp(input: {
  readonly purpose: IdentityStepUpPurpose;
  readonly assertion: AuthenticationResponseJSON;
}): Promise<void> {
  return apiRequest("/security/identity/passkey/verify", {
    method: "POST",
    body: JSON.stringify(input),
  });
}
