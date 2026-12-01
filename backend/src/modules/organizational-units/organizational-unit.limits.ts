/**
 * W2.63 (`BA-organizational-units-08`): the operative bounds of this module.
 *
 * The audit found four unbounded paths — the whole-table tree read, the
 * per-unit user read, the user list on the detail, and the descendant rewrite
 * that runs one `UPDATE` per node inside the hierarchy lock. Each is now
 * bounded here and refused with a named error **above** the bound, so the cost
 * of any single request is a known constant instead of a function of tenant
 * size.
 *
 * The numbers are deliberately generous for the shapes this screen serves (a
 * company tree is hundreds of units, not hundreds of thousands) but small enough
 * that a request cannot exhaust the heap or hold the hierarchy lock for seconds:
 *
 * - `maximumTreeNodes` — one tree read may assemble at most this many units.
 *   The query asks for `limit + 1`, so the check itself costs one row.
 * - `maximumSubtreeRewriteNodes` — a rename/reparent may rewrite at most this
 *   many descendant rows in one transaction. Above it the edit is refused while
 *   it is still cheap to refuse, instead of holding the tree lock for a long
 *   write that every other hierarchy writer is queued behind.
 * - `userListDefaultTake` / `userListMaximumTake` — page size of
 *   `GET /organizational-units/:id/users`; the DTO clamps, the read pages.
 * - `detailUserPreview` — the detail carries at most this many users plus a
 *   true `userCount`, the same split `GET /groups/:id` uses for members.
 */
export const organizationalUnitLimits = {
  maximumTreeNodes: 2000,
  maximumSubtreeRewriteNodes: 1000,
  userListDefaultTake: 50,
  userListMaximumTake: 100,
  detailUserPreview: 50,
} as const;
