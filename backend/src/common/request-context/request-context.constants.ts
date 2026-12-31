export const requestIdHeaderName = 'x-request-id';
export const requestIdResponseHeaderName = 'X-Request-Id';
export const recentRequestLogMaxEntries = 50_000;
export const defaultRequestLogRetentionDays = 14;
export const maxRequestLogRetentionDays = 30;

export function assertRequestLogRetentionDays(
  retentionDays: number,
): asserts retentionDays is number {
  if (
    !Number.isInteger(retentionDays) ||
    retentionDays < 1 ||
    retentionDays > maxRequestLogRetentionDays
  ) {
    throw new RangeError(
      `request log retention must be an integer between 1 and ${maxRequestLogRetentionDays} days`,
    );
  }
}
