import { ApiError } from "@/services/api";

export type ApiErrorKey =
  | "errors.unauthorized"
  | "errors.forbidden"
  | "errors.notFound"
  | "errors.conflict"
  | "errors.validation"
  | "errors.setupRequired"
  | "errors.readOnly"
  | "errors.settingDependency"
  /**
   * W3.26 (`BA-settings-03`): another administrator saved first, so this write
   * was refused instead of overwriting a configuration nobody looked at.
   */
  | "errors.configStale"
  /**
   * W3.55 (`BA-settings-04`): the key is written by the install workflow, so the
   * registry API refuses it even for a client that holds `settings.write`.
   */
  | "errors.settingReadOnly"
  /**
   * W3.56 (`BA-settings-06`): the value is the placeholder a read hands out for a
   * secret. It is not a credential and could never be one.
   */
  | "errors.settingValueReserved"
  | "errors.settingWriteCommand"
  /**
   * W3.59 (`BA-settings-09`): the reset plan the administrator confirmed is no
   * longer the plan the server would execute. "Check your input" would be wrong —
   * the input is fine; the world moved. Saying so is the whole point of the token.
   */
  | "errors.settingPreviewStale"
  | "errors.settingPreviewInvalid"
  | "errors.settingPreconditionInvalid"
  | "errors.server"
  | "errors.network"
  | "errors.payloadTooLarge"
  /**
   * W2.65 (`BA-security-10`): 429 now has a real source — a session that spent its
   * step-up ceremony budget. Before this it fell through to `errors.network`,
   * which told the user to check their connection while the server was asking
   * them to wait.
   */
  | "errors.rateLimited";

const statusKeys: Partial<Record<number, ApiErrorKey>> = {
  400: "errors.validation",
  401: "errors.unauthorized",
  403: "errors.forbidden",
  404: "errors.notFound",
  409: "errors.conflict",
  413: "errors.payloadTooLarge",
  422: "errors.validation",
  429: "errors.rateLimited",
  503: "errors.setupRequired",
};

const codeKeys: Partial<Record<string, ApiErrorKey>> = {
  SETUP_REQUIRED: "errors.setupRequired",
  READ_ONLY_MODE: "errors.readOnly",
  // a setting cannot be switched on while its parents are off —
  // saying "check the input" (the generic 400 text) would hide the real reason.
  SETTING_DEPENDENCY_UNMET: "errors.settingDependency",
  // W3.26: another administrator saved while this screen was open; nothing was
  // written, so the text has to say "reload", not "check your input".
  CONFIG_STALE: "errors.configStale",
  // W3.55: the key belongs to the install workflow. "Check your input" would be
  // wrong — the value may be fine; this client may just not write it.
  SETTING_READ_ONLY: "errors.settingReadOnly",
  // W3.56: "the field is invalid" would be wrong — the field is fine, it holds
  // the marker the screen itself showed.
  SETTING_VALUE_RESERVED: "errors.settingValueReserved",
  SETTING_WRITE_COMMAND_INVALID: "errors.settingWriteCommand",
  SETTINGS_PREVIEW_STALE: "errors.settingPreviewStale",
  SETTINGS_PREVIEW_INVALID: "errors.settingPreviewInvalid",
  SETTINGS_PRECONDITION_INVALID: "errors.settingPreconditionInvalid",
  INCIDENT_STATUS_UNAVAILABLE: "errors.server",
};

/// Shared mapper for modules without a domain-specific error map.
/// Ticket flows keep using mapTicketError, which carries ticket error codes.
export function mapApiError(error: unknown): ApiErrorKey {
  if (!(error instanceof ApiError)) {
    return "errors.network";
  }
  const byCode = codeKeys[error.code];
  if (byCode !== undefined) {
    return byCode;
  }
  const byStatus = statusKeys[error.status];
  if (byStatus !== undefined) {
    return byStatus;
  }
  return error.status >= 500 ? "errors.server" : "errors.network";
}

/// The backend attaches a requestId to some failures; surfacing it lets an
/// operator correlate the UI message with the backend log entry.
export function readApiRequestId(error: unknown): string | null {
  if (!(error instanceof ApiError)) {
    return null;
  }
  return error.requestId;
}
