/**
 * E2E specs run against a **shared stack deployed from `master`**, not against the
 * branch that opened the pull request (see `ci.yml`: `E2E_BASE_URL` is a variable of
 * the repository, and the job only probes it). A spec that introduces a new error
 * detail therefore meets the *old* response shape while its own pull request runs —
 * and the *new* one after the merge is deployed.
 *
 * Domain codes are stable across both, but where the detail lives is not: the API
 * sends `{ code, message, details, requestId }`, while the first version of the group
 * mapper spread the fields on top of the body (they were dropped by
 * `formatErrorResponse`). This helper reads the canonical place first and accepts the
 * legacy top level, so the E2E asserts **behaviour** in both states; the canonical
 * shape is pinned by `backend/src/modules/groups/map-groups-error.spec.ts`, which
 * runs against the code of this branch.
 */
export function readErrorDetail(body: unknown, key: string): unknown {
  if (typeof body !== 'object' || body === null) return undefined;
  const record = body as Record<string, unknown>;
  const details = record.details;
  if (typeof details === 'object' && details !== null) {
    const nested = (details as Record<string, unknown>)[key];
    if (nested !== undefined) return nested;
  }
  return record[key];
}
