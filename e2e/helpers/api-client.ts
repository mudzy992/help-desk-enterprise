import {
  readApiSessionCookie,
  saveApiSessionCookie,
} from "./api-session-store";
import { readE2EEnvironment } from "./environment";
import {
  currentStep,
  saveMfaSecret,
  totpForStep,
  TOTP_REPLAY_CODE,
  withFreshTotpCode,
} from "./mfa";

/**
 * Connect-phase network errors: the request never reached the API, so repeating
 * it cannot duplicate a write (undici throws these from the connector).
 */
const connectFailures = new Set([
  "UND_ERR_CONNECT_TIMEOUT",
  "ECONNREFUSED",
  "ENOTFOUND",
  "EAI_AGAIN",
  "EHOSTUNREACH",
  "ENETUNREACH",
]);

/**
 * Gateway statuses, and the delays between the retries of one request.
 *
 * Nightly run 44049572740 (2026-11-17): mid-run the reverse proxy answered HTTP
 * 503 with its own HTML page ("Site not available") while the app container was
 * restarting; 13 specs died on `ApiRequestError: HTTP_503: <!DOCTYPE html>`.
 * A body that is HTML (never our contract — every API error is JSON) proves the
 * request stopped at the proxy and **never reached the application**, so it is
 * safe to repeat for any method, exactly like a connect failure. The budget is
 * ~32 s, which bridges a rolling restart; a longer outage is the watchdog's job
 * (`scripts/run-e2e.mjs` stops the run and names it) — retrying forever would
 * just turn a failed job into a hung one.
 */
const gatewayStatuses = new Set([502, 503, 504]);
const defaultGatewayRetryDelaysMs = [2_000, 10_000, 20_000];

/**
 * `E2E_GATEWAY_RETRY_DELAYS_MS=10,10` shortens the budget — the offline unit
 * test (`unit/api-client-gateway-retry.spec.ts`) cannot wait 32 s per case.
 */
function gatewayRetryDelays(): readonly number[] {
  const raw = process.env.E2E_GATEWAY_RETRY_DELAYS_MS?.trim();
  if (raw === undefined || raw === "") return defaultGatewayRetryDelaysMs;
  const parsed = raw
    .split(",")
    .map((part) => Number(part.trim()))
    .filter((value) => Number.isFinite(value) && value >= 0);
  return parsed.length > 0 ? parsed : defaultGatewayRetryDelaysMs;
}

/**
 * Our API always answers an error as JSON with a `code`; anything else on a
 * gateway status (an HTML page, plain text, an empty body) came from the proxy
 * in front of the application.
 */
async function isProxyAnswer(response: Response): Promise<boolean> {
  try {
    const text = (await response.clone().text()).trim();
    if (text.length === 0) return true;
    try {
      const parsed = JSON.parse(text) as { readonly code?: unknown };
      return typeof parsed.code !== "string";
    } catch {
      return true;
    }
  } catch {
    return true;
  }
}

export type ApiErrorBody = {
  readonly code?: string;
  readonly message?: string;
  readonly details?: Record<string, unknown>;
};

/**
 * Paket 5.4.0-f: a non-2xx answer with its parsed body. The message stays the
 * `CODE: <json>` shape every existing caller matches on (`canSignIn`, the specs
 * that assert on `INVALID_CREDENTIALS` / `MUST_REQUIRED_PASSWORD`), while the
 * code, the status and `details` become fields — the password provisioning needs
 * `details.violations` to tell "the deployment refused this password" (policy,
 * Pwned Passwords) from a real failure.
 */
export class ApiRequestError extends Error {
  constructor(
    message: string,
    readonly status: number,
    readonly code: string,
    readonly details: Record<string, unknown> | null,
  ) {
    super(message);
    this.name = "ApiRequestError";
  }

  /** `details.violations`, as the password policy reports them. */
  get violations(): readonly string[] {
    const violations = this.details?.violations;
    return Array.isArray(violations)
      ? violations.filter((entry): entry is string => typeof entry === "string")
      : [];
  }
}

const SESSION_COOKIE_NAME = "helpdesk_session";
const UNSAFE_METHODS = new Set(["POST", "PUT", "PATCH", "DELETE"]);

export class ApiClient {
  private authorization: string | null = null;
  /** The HttpOnly session cookie the API set on sign-in, replayed like a browser would. */
  private sessionCookie: string | null = null;

  constructor(
    private readonly apiUrl = readE2EEnvironment().apiUrl,
    private readonly appOrigin = readE2EEnvironment().baseUrl,
  ) {}

  setBearerToken(token: string | null): void {
    this.authorization = token;
  }

  hasSession(): boolean {
    return this.sessionCookie !== null || this.authorization !== null;
  }

  /**
   * Paket 2.1: password → (MFA verify | forced MFA enrollment) → session cookie.
   * The enrollment secret is stored for later sign-ins (helpers/mfa.ts). Returns
   * the opaque session value so callers can assert that a session was issued.
   */
  async login(
    email: string,
    password: string,
    options?: { readonly newSession?: boolean },
  ): Promise<string> {
    if (options?.newSession !== true) {
      const cached = readApiSessionCookie(email);
      if (cached !== null) {
        this.sessionCookie = cached;
        try {
          await this.requestJson("/auth/security");
          return cached;
        } catch {
          this.sessionCookie = null;
        }
      }
    }
    type LoginBody = {
      status?: string;
      mfaToken?: string;
    };
    let body = await this.requestJson<LoginBody>("/auth/login", {
      method: "POST",
      body: JSON.stringify({ email, password }),
    });
    if (body.status === "MFA_ENROLLMENT_REQUIRED" && body.mfaToken) {
      const { secret } = await this.requestJson<{ secret: string }>(
        "/auth/mfa/enroll/start",
        {
          method: "POST",
          body: JSON.stringify({ mfaToken: body.mfaToken }),
        },
      );
      const step = currentStep();
      body = await this.requestJson<LoginBody>("/auth/mfa/enroll/confirm", {
        method: "POST",
        body: JSON.stringify({
          mfaToken: body.mfaToken,
          code: totpForStep(secret, step),
        }),
      });
      saveMfaSecret(email, secret, step);
    } else if (body.status === "MFA_REQUIRED" && body.mfaToken) {
      const mfaToken = body.mfaToken;
      body = await this.requestJsonWithTotp<LoginBody>(
        "/auth/mfa/verify",
        email,
        { mfaToken },
      );
    } else if (body.status !== undefined) {
      throw new Error(`Login requires ${body.status}`);
    }
    if (this.sessionCookie !== null) {
      saveApiSessionCookie(email, this.sessionCookie);
      return this.sessionCookie;
    }
    throw new Error(
      "Login response did not set helpdesk_session; browser E2E requires the HttpOnly cookie contract",
    );
  }

  /**
   * A POST whose body carries a fresh TOTP code (`{...payload, code}`), retried
   * once with the next time step when the server answers `MFA_INVALID_CODE`
   * because another E2E job spent the same step (helpers/mfa.ts).
   */
  async requestJsonWithTotp<T>(
    path: string,
    email: string,
    payload: Record<string, unknown> = {},
  ): Promise<T> {
    return withFreshTotpCode(email, (code) =>
      this.requestJson<T>(path, {
        method: "POST",
        body: JSON.stringify({ ...payload, code }),
      }),
    );
  }

  /** Same retry contract as `requestJsonWithTotp`, for callers that assert on the raw response. */
  async requestWithTotp(
    path: string,
    email: string,
    payload: Record<string, unknown> = {},
  ): Promise<Response> {
    return withFreshTotpCode(email, async (code) => {
      const response = await this.request(path, {
        method: "POST",
        body: JSON.stringify({ ...payload, code }),
      });
      if (response.ok) return response;
      const text = await response.clone().text();
      if (text.includes(TOTP_REPLAY_CODE)) {
        throw new ApiRequestError(
          `${TOTP_REPLAY_CODE}: ${text} (from POST ${path})`,
          response.status,
          TOTP_REPLAY_CODE,
          null,
        );
      }
      return response;
    });
  }

  async requestJson<T>(path: string, init: RequestInit = {}): Promise<T> {
    const response = await this.request(path, init);
    const text = await response.text();
    if (!response.ok) {
      let code = `HTTP_${response.status}`;
      let details: Record<string, unknown> | null = null;
      try {
        const parsed = JSON.parse(text) as ApiErrorBody;
        if (typeof parsed.code === "string") {
          code = parsed.code;
        }
        details =
          typeof parsed.details === "object" && parsed.details !== null
            ? parsed.details
            : null;
      } catch {
        // keep HTTP status code
      }
      // Nightly run 44999494543 (2026-11-22): `ApiRequestError: CONFIG_VALIDATION_FAILED: {…}`
      // did not say *which* call failed, so the flaky 09-config-ops flake could have been
      // the create, the validate, the shadow or the rollback. The answer keeps the
      // `CODE: <body>` prefix every existing assertion matches on and appends the request.
      const method = (init.method ?? "GET").toUpperCase();
      throw new ApiRequestError(
        `${code}: ${text} (from ${method} ${path})`,
        response.status,
        code,
        details,
      );
    }
    if (text.length === 0) {
      return undefined as T;
    }
    return JSON.parse(text) as T;
  }

  /**
   * W2.61 (`BA-groups-09`) transition reader: the E2E stack is deployed from
   * `master` through Coolify, so a pull request that changes a collection
   * contract is measured against the **previous** API. This reads either shape
   * and, when the collection is already paged, walks its cursors — so the same
   * spec is green before and after the deploy, and the paged branch is what
   * actually runs once the merged commit is live.
   *
   * The first request carries no parameters on purpose: an older API rejects
   * unknown query keys (`forbidNonWhitelisted`), and `take` is only appended
   * once the first answer proved the collection is paged.
   *
   * Remove the array branch when no environment serves the array shape.
   */
  async requestCollection<T>(
    path: string,
    take = 100,
    maximumPages = 200,
  ): Promise<readonly T[]> {
    const first: unknown = await this.requestJson<unknown>(path);
    if (Array.isArray(first)) {
      return first as readonly T[];
    }
    if (
      typeof first !== "object" ||
      first === null ||
      !Array.isArray((first as { items?: unknown }).items) ||
      typeof (first as { hasMore?: unknown }).hasMore !== "boolean"
    ) {
      throw new Error(
        `[e2e] ${path} returned neither a list nor a paged list.`,
      );
    }
    const items: T[] = [...(first as { items: readonly T[] }).items];
    let hasMore = (first as { hasMore: boolean }).hasMore;
    let cursor: string | null =
      (first as { nextCursor?: string | null }).nextCursor ?? null;
    if (!hasMore) return items;
    const seenCursors = new Set<string>();
    for (let pageNumber = 1; pageNumber < maximumPages; pageNumber += 1) {
      if (cursor === null || cursor.length === 0) {
        throw new Error(
          `[e2e] ${path} reported another page without a next cursor.`,
        );
      }
      if (seenCursors.has(cursor)) {
        throw new Error(`[e2e] ${path} repeated cursor ${cursor}.`);
      }
      seenCursors.add(cursor);
      const page = await this.requestJson<{
        readonly items: readonly T[];
        readonly hasMore: boolean;
        readonly nextCursor: string | null;
      }>(
        `${path}${path.includes("?") ? "&" : "?"}take=${take}&cursor=${encodeURIComponent(cursor)}`,
      );
      if (!Array.isArray(page.items) || typeof page.hasMore !== "boolean") {
        throw new Error(`[e2e] ${path} stopped answering with a paged list.`);
      }
      items.push(...page.items);
      hasMore = page.hasMore;
      cursor = page.nextCursor;
      if (!hasMore) return items;
    }
    throw new Error(
      `[e2e] ${path} exceeded its ${maximumPages}-page fetch ceiling; narrow the list query.`,
    );
  }

  /** Read a cursor endpoint to completion within an explicit page ceiling. */
  async requestAllPages<T>(
    path: string,
    take = 100,
    maximumPages = 200,
  ): Promise<readonly T[]> {
    if (!Number.isInteger(take) || take < 1 || take > 100) {
      throw new RangeError(
        "[e2e] paginated API take must be an integer between 1 and 100.",
      );
    }
    if (
      !Number.isInteger(maximumPages) ||
      maximumPages < 1 ||
      maximumPages > 2_000
    ) {
      throw new RangeError(
        "[e2e] paginated API maximumPages must be an integer between 1 and 2000.",
      );
    }

    const endpoint = new URL(path, "http://e2e.invalid");
    endpoint.searchParams.set("take", String(take));
    const seenCursors = new Set<string>();
    const items: T[] = [];
    let cursor: string | null = null;

    for (let pageNumber = 0; pageNumber < maximumPages; pageNumber += 1) {
      if (cursor === null) endpoint.searchParams.delete("cursor");
      else endpoint.searchParams.set("cursor", cursor);
      const page = await this.requestJson<{
        readonly items: readonly T[];
        readonly hasMore: boolean;
        readonly nextCursor: string | null;
      }>(`${endpoint.pathname}${endpoint.search}`);
      if (!Array.isArray(page.items) || typeof page.hasMore !== "boolean") {
        throw new Error(
          `[e2e] ${path} did not return a cursor-paginated response.`,
        );
      }
      items.push(...page.items);
      if (!page.hasMore) return items;
      if (typeof page.nextCursor !== "string" || page.nextCursor.length === 0) {
        throw new Error(
          `[e2e] ${path} reported another page without a next cursor.`,
        );
      }
      if (seenCursors.has(page.nextCursor)) {
        throw new Error(`[e2e] ${path} repeated cursor ${page.nextCursor}.`);
      }
      seenCursors.add(page.nextCursor);
      cursor = page.nextCursor;
    }
    throw new Error(
      `[e2e] ${path} exceeded its ${maximumPages}-page fetch ceiling; narrow the list query.`,
    );
  }

  async request(
    path: string,
    init: RequestInit = {},
    options: { readonly origin?: string | null } = {},
  ): Promise<Response> {
    const headers = new Headers(init.headers);
    // FormData (uploads) sets its own multipart boundary.
    if (
      !headers.has("Content-Type") &&
      init.body !== undefined &&
      !(init.body instanceof FormData)
    ) {
      headers.set("Content-Type", "application/json");
    }
    const installToken = process.env.E2E_INSTALL_TOKEN;
    if (path.startsWith("/install/") && installToken) {
      headers.set("X-Install-Token", installToken);
    }
    if (this.authorization !== null) {
      headers.set("Authorization", `Bearer ${this.authorization}`);
    } else if (this.sessionCookie !== null) {
      headers.set("Cookie", `${SESSION_COOKIE_NAME}=${this.sessionCookie}`);
      // Browsers send Origin on state-changing requests; the API trusts a cookie session only from an allowed origin.
      // A one-request override lets the CSRF E2E prove that missing/foreign origins are rejected.
      if (UNSAFE_METHODS.has((init.method ?? "GET").toUpperCase())) {
        if (options.origin === null) headers.delete("Origin");
        else headers.set("Origin", options.origin ?? this.appOrigin);
      }
    }
    return this.send(path, init, headers, 0);
  }

  /**
   * First real e2e run (2026-10-05): two asset specs failed with a bare
   * `TypeError: fetch failed` — no method, no path, no cause, so the job log did
   * not say whether the API was unreachable (a redeploy?) or the TLS/DNS broke.
   * Every network-level failure now names the request and carries the cause
   * (`ECONNREFUSED`, `ENOTFOUND`, `UND_ERR_SOCKET`, …).
   *
   * Retry policy, both cases up to twice with a short backoff:
   *
   * - a `GET` is always safe to repeat;
   * - **any method is repeated when the connection never opened** — the full run
   *   of 2026-10-05 lost specs 23 and 24 to `UND_ERR_CONNECT_TIMEOUT` after 57
   *   minutes, and a request that never reached the API cannot have written
   *   anything. `CONNECT_FAILURES` lists exactly the connect-phase codes;
   *   a reset/timeout after sending (`UND_ERR_SOCKET`, `ECONNRESET`) is never
   *   repeated for a write.
   */
  private captureSessionCookie(response: Response): void {
    const cookie = response.headers
      .getSetCookie()
      .find((entry) => entry.startsWith(`${SESSION_COOKIE_NAME}=`));
    if (cookie === undefined) {
      return;
    }
    const value =
      cookie.slice(SESSION_COOKIE_NAME.length + 1).split(";")[0] ?? "";
    this.sessionCookie = value.length > 0 ? value : null;
  }

  private async send(
    path: string,
    init: RequestInit,
    headers: Headers,
    attempt: number,
    gatewayAttempt = 0,
  ): Promise<Response> {
    const method = (init.method ?? "GET").toUpperCase();
    try {
      const response = await fetch(`${this.apiUrl}${path}`, {
        ...init,
        headers,
        signal: init.signal ?? AbortSignal.timeout(30_000),
      });
      this.captureSessionCookie(response);
      if (
        gatewayStatuses.has(response.status) &&
        (await isProxyAnswer(response))
      ) {
        const delays = gatewayRetryDelays();
        const delay = delays[gatewayAttempt];
        if (delay !== undefined) {
          console.warn(
            `[e2e] ${method} ${path} -> HTTP ${response.status} from the reverse proxy (the app did not answer). ` +
              `Retrying in ${delay} ms (${gatewayAttempt + 1}/${delays.length}).`,
          );
          await new Promise((resolve) => setTimeout(resolve, delay));
          return this.send(path, init, headers, attempt, gatewayAttempt + 1);
        }
        throw new ApiRequestError(
          `STACK_UNAVAILABLE: ${method} ${path} was answered by the reverse proxy with HTTP ${response.status} ` +
            `after ${gatewayAttempt + 1} attempts — the application behind ${this.apiUrl} is down or restarting. ` +
            "The request never reached the app, so nothing was written. Check the stack, then re-run.",
          response.status,
          "STACK_UNAVAILABLE",
          null,
        );
      }
      return response;
    } catch (error) {
      if (error instanceof ApiRequestError) throw error;
      const cause = (error as { readonly cause?: unknown }).cause;
      const causeCode =
        typeof cause === "object" && cause !== null && "code" in cause
          ? String((cause as { readonly code?: unknown }).code)
          : "";
      const causeMessage =
        cause instanceof Error ? cause.message : String(cause ?? "");
      const detail = [causeCode, causeMessage]
        .filter((part) => part.length > 0)
        .join(" / ");
      const retryable = method === "GET" || connectFailures.has(causeCode);
      if (retryable && attempt < 2) {
        await new Promise((resolve) =>
          setTimeout(resolve, 2_000 * (attempt + 1)),
        );
        return this.send(path, init, headers, attempt + 1);
      }
      throw new Error(
        `NETWORK ${method} ${path} failed: ${error instanceof Error ? error.message : String(error)}` +
          (detail.length > 0 ? ` (cause: ${detail})` : "") +
          ` — the API at ${this.apiUrl} was not reachable from the runner.`,
        { cause: error },
      );
    }
  }
}
