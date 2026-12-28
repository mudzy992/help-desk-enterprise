import { ApiClient, ApiRequestError } from './api-client';

const MAX_RATE_LIMIT_WAITS = 2;
const MIN_RATE_LIMIT_WAIT_SECONDS = 30;
const DEFAULT_RATE_LIMIT_WAIT_CAP_SECONDS = 900;

export type LoginRateLimitBackoffOptions = {
  /** Injectable only to keep the offline unit tests independent of wall-clock time. */
  readonly wait?: (milliseconds: number) => Promise<void>;
};

function sleep(milliseconds: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, milliseconds));
}

/**
 * Retries a login operation only for the API's explicit
 * `TOO_MANY_LOGIN_ATTEMPTS` response. This is safe for both `ApiClient.login`
 * and a forced-password login: the limiter returns the 429 before invoking the
 * authentication service, and no credential or application write has occurred.
 * Other errors, including invalid credentials, are never retried.
 */
export async function withLoginRateLimitBackoff<T>(
  operation: () => Promise<T>,
  label: string,
  options: LoginRateLimitBackoffOptions = {},
): Promise<T> {
  let waits = 0;
  for (;;) {
    try {
      return await operation();
    } catch (error) {
      if (!(error instanceof ApiRequestError) || error.code !== 'TOO_MANY_LOGIN_ATTEMPTS') {
        throw error;
      }
      if (waits >= MAX_RATE_LIMIT_WAITS) {
        throw new Error(
          `[e2e] ${label} remained rate-limited after ${waits} backoff waits`,
          { cause: error },
        );
      }

      const reportedRetryAfter = Number(error.details?.retryAfterSeconds ?? 60);
      const retryAfter = Number.isFinite(reportedRetryAfter) && reportedRetryAfter > 0
        ? reportedRetryAfter
        : 60;
      const configuredCap = Number(
        process.env.E2E_LOGIN_RATE_LIMIT_WAIT_CAP ?? DEFAULT_RATE_LIMIT_WAIT_CAP_SECONDS,
      );
      const cap = Number.isFinite(configuredCap)
        ? Math.max(MIN_RATE_LIMIT_WAIT_SECONDS, configuredCap)
        : DEFAULT_RATE_LIMIT_WAIT_CAP_SECONDS;
      const delayMs = Math.min(Math.max(retryAfter, MIN_RATE_LIMIT_WAIT_SECONDS), cap) * 1000;
      waits += 1;
      console.warn(
        `[e2e] ${label} received TOO_MANY_LOGIN_ATTEMPTS; waiting ${Math.round(delayMs / 1000)}s ` +
          `(backoff ${waits}/${MAX_RATE_LIMIT_WAITS})…`,
      );
      await (options.wait ?? sleep)(delayMs);
    }
  }
}

/**
 * One login with short waits when the stack returns `TOO_MANY_LOGIN_ATTEMPTS`
 * (usually after a burst of failed sign-ins in an earlier run).
 */
export function loginWithRateLimitBackoff(
  api: ApiClient,
  email: string,
  password: string,
): Promise<string> {
  return withLoginRateLimitBackoff(
    () => api.login(email, password),
    `login for ${email}`,
  );
}
