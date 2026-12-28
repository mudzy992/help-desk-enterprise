import { expect, test } from '@playwright/test';
import { ApiRequestError } from '../helpers/api-client';
import { withLoginRateLimitBackoff } from '../helpers/login-with-backoff';

function loginRateLimit(retryAfterSeconds: number): ApiRequestError {
  return new ApiRequestError(
    'TOO_MANY_LOGIN_ATTEMPTS',
    429,
    'TOO_MANY_LOGIN_ATTEMPTS',
    { retryAfterSeconds },
  );
}

test('a login throttle waits at least 30 seconds and then retries', async () => {
  let attempts = 0;
  const waits: number[] = [];

  const result = await withLoginRateLimitBackoff(
    async () => {
      attempts += 1;
      if (attempts === 1) throw loginRateLimit(10);
      return 'session-cookie';
    },
    'spec 64 requester login',
    { wait: async (milliseconds) => { waits.push(milliseconds); } },
  );

  expect(result).toBe('session-cookie');
  expect(attempts).toBe(2);
  expect(waits).toEqual([30_000]);
});

test('a persistent login throttle stops after two waits and names the login stage', async () => {
  let attempts = 0;
  const waits: number[] = [];
  const result = await withLoginRateLimitBackoff(
    async () => {
      attempts += 1;
      throw loginRateLimit(10);
    },
    'spec 64 approver login',
    { wait: async (milliseconds) => { waits.push(milliseconds); } },
  ).catch((error: unknown) => error);

  expect(result).toBeInstanceOf(Error);
  expect((result as Error).message).toContain('spec 64 approver login');
  expect((result as Error).cause).toBeInstanceOf(ApiRequestError);
  expect(attempts).toBe(3);
  expect(waits).toEqual([30_000, 30_000]);
});

test('invalid credentials are not retried as a rate-limit response', async () => {
  const invalidCredentials = new ApiRequestError(
    'INVALID_CREDENTIALS',
    401,
    'INVALID_CREDENTIALS',
    null,
  );
  let attempts = 0;
  const waits: number[] = [];
  const result = await withLoginRateLimitBackoff(
    async () => {
      attempts += 1;
      throw invalidCredentials;
    },
    'spec 64 requester login',
    { wait: async (milliseconds) => { waits.push(milliseconds); } },
  ).catch((error: unknown) => error);

  expect(result).toBe(invalidCredentials);
  expect(attempts).toBe(1);
  expect(waits).toEqual([]);
});
