import { getRequestId } from '../../common/request-context/request-context.storage';

/**
 * One `AppSetting` snapshot per in-flight request.
 *
 * Why this exists: every configuration loader reads its keys through `SettingsService`
 * with one `await` per key, and each read used to be its own `findUnique`. The ticket
 * list paid roughly twelve of its eighteen measured queries per request that way
 * (CI smoke 2026-09-24, `perf/results/ci-smoke-2026-09-24.md` §2). Reading the whole
 * table once per request — it is ~100 small rows — turns N round trips into 1.
 *
 * Two properties keep it honest:
 *
 * - the snapshot is scoped to the request id; a request that writes a setting updates
 *   its own snapshot (`rememberSettingValue`). The listing behind it may be reused
 *   across requests for a few seconds — see "Cross-request reuse" below;
 * - outside a request (worker jobs, boot, scripts) there is no request id and every call
 *   falls back to the caller's single read, so background work always sees what was just
 *   written.
 *
 * A client that cannot list rows (the hand-written delegates in unit tests) is detected
 * once per request and falls back to the same single-read path.
 */

/**
 * Cross-request reuse (2026-09-24, "maksimum" korak): the listing a request made is
 * reused by the next requests for a few seconds instead of being re-read by each of
 * them. It was the one query EVERY authenticated request paid (~1.0 of the 5.0
 * average). Rules:
 *
 * - TTL `SETTINGS_SNAPSHOT_TTL_MS` (default 5000 ms; `0` switches reuse off and
 *   restores the strict one-listing-per-request behaviour);
 * - every write through `SettingsService` (and the install / config-restore writers)
 *   drops the shared listing on this instance immediately, so read-after-write in the
 *   next request is exact here; other instances converge within the TTL;
 * - the shared listing is keyed by client (`WeakMap`), so a test's in-memory client
 *   never sees another test's rows;
 * - each request still gets its own copy, so `rememberSettingValue` stays local.
 */
let sharedTtlMs = readSharedTtl();
let shared = new WeakMap<object, { readonly expiresAt: number; readonly rows: Promise<SettingsSnapshot | null> }>();

/** In-flight requests whose snapshot is kept; older entries are dropped first. */
export const maxSettingsSnapshots = 200;

type StoredSettingValue = unknown;

type SettingsSnapshot = Map<string, StoredSettingValue>;

type SettingsSnapshotSource = {
  readonly appSetting: {
    findMany: (args: {
      readonly select: { readonly key: true; readonly value: true };
    }) => Promise<readonly { readonly key: string; readonly value: unknown }[]>;
  };
};

/** `null` marks a request whose client cannot list rows — do not try again for it. */
const snapshots = new Map<string, SettingsSnapshot | null>();

/**
 * W3.26 (`BA-settings-02`, second pass): requests that already forced a fresh
 * listing. The critical read (see `settings-critical-snapshot.ts`) re-drops the
 * cross-request listing once and then *shares* the result with every other
 * settings read in the same request - which is why enforcement freshness costs
 * no extra query: one listing per request, exactly as before.
 */
const freshened = new Set<string>();

/**
 * Returns the stored value for `key`, reading the whole table once per request.
 *
 * `readOne` is the caller's own single-key read and stays the fallback for everything
 * the optimisation does not cover (no request id, no `findMany`, a failed listing).
 */
export async function readSettingWithSnapshot(input: {
  readonly prisma: SettingsSnapshotSource;
  readonly key: string;
  readonly readOne: () => Promise<StoredSettingValue>;
}): Promise<StoredSettingValue> {
  const requestId = getRequestId();
  if (requestId === undefined) {
    return input.readOne();
  }
  if (!snapshots.has(requestId)) {
    snapshots.set(requestId, await loadSnapshot(input.prisma));
    trimSnapshots();
  }
  const snapshot = snapshots.get(requestId);
  if (snapshot === null || snapshot === undefined) {
    return input.readOne();
  }
  return snapshot.get(input.key);
}

/**
 * Reads a value out of a listing that is **fresh as of this request**.
 *
 * The shared listing may be up to `SETTINGS_SNAPSHOT_TTL_MS` old, which is fine
 * for branding and prefixes and unacceptable for a policy decision. The first
 * call in a request drops that shared listing, lists the table once, and keeps
 * the result for the rest of the request; later calls (critical or ordinary) read
 * the same map. So a request pays one query either way, and every key it reads
 * comes from a snapshot no older than its first settings read.
 *
 * `listed: false` means "there is no listing to answer from" (no request id, a
 * client that cannot list, or a failed query); the caller then uses its own read.
 */
export async function readFreshListingValue(input: {
  readonly prisma: SettingsSnapshotSource;
  readonly key: string;
}): Promise<{ readonly listed: false } | { readonly listed: true; readonly value: unknown }> {
  const requestId = getRequestId();
  if (requestId === undefined) {
    return { listed: false };
  }
  if (typeof input.prisma?.appSetting?.findMany !== 'function') {
    return { listed: false };
  }
  if (!freshened.has(requestId)) {
    freshened.add(requestId);
    const rows = await listSnapshot(input.prisma);
    // Publish, do not just drop: dropping would make every *other* request pay
    // its own listing until the next hit, which is how one fresh read turned into
    // one extra query per request in the smoke (`/tickets` went from 2 to 3).
    if (rows !== null && sharedTtlMs > 0) {
      shared.set(input.prisma, {
        expiresAt: Date.now() + sharedTtlMs,
        rows: Promise.resolve(rows),
      });
    }
    snapshots.set(requestId, rows === null ? null : new Map(rows));
    trimSnapshots();
  }
  const snapshot = snapshots.get(requestId);
  if (snapshot === null || snapshot === undefined) {
    return { listed: false };
  }
  return { listed: true, value: snapshot.get(input.key) };
}

/**
 * Publishes a value written during this request, so a read-after-write in the same
 * request does not see the pre-write snapshot. A request whose snapshot was not loaded
 * yet needs nothing: the next read lists the table and finds the new value.
 */
export function rememberSettingValue(
  key: string,
  value: StoredSettingValue,
): void {
  const requestId = getRequestId();
  if (requestId === undefined) {
    return;
  }
  snapshots.get(requestId)?.set(key, value);
  invalidateSharedSettingsSnapshot();
}

/** Drops the cross-request listing (call after any `AppSetting` write). */
export function invalidateSharedSettingsSnapshot(): void {
  shared = new WeakMap();
}

/** Test helper — overrides the cross-request TTL (`0` = off). */
export function setSharedSettingsSnapshotTtlMs(ttlMs: number): void {
  sharedTtlMs = ttlMs;
  invalidateSharedSettingsSnapshot();
}

/** Test helper — drops all snapshots so cases cannot see each other's requests. */
export function resetSettingsSnapshots(): void {
  snapshots.clear();
  freshened.clear();
  invalidateSharedSettingsSnapshot();
  sharedTtlMs = readSharedTtl();
}

/** Test helper — how many requests currently hold a snapshot. */
export function readSettingsSnapshotCount(): number {
  return snapshots.size;
}

async function loadSnapshot(
  prisma: SettingsSnapshotSource,
): Promise<SettingsSnapshot | null> {
  if (typeof prisma?.appSetting?.findMany !== 'function') {
    return null;
  }
  if (sharedTtlMs <= 0) {
    return listSnapshot(prisma);
  }
  const now = Date.now();
  const cached = shared.get(prisma);
  if (cached !== undefined && cached.expiresAt > now) {
    const rows = await cached.rows;
    return rows === null ? null : new Map(rows);
  }
  const bucket = shared;
  const entry = { expiresAt: now + sharedTtlMs, rows: listSnapshot(prisma) };
  bucket.set(prisma, entry);
  const rows = await entry.rows;
  if (rows === null && bucket.get(prisma) === entry) {
    bucket.delete(prisma);
  }
  return rows === null ? null : new Map(rows);
}

async function listSnapshot(
  prisma: SettingsSnapshotSource,
): Promise<SettingsSnapshot | null> {
  try {
    const rows = await prisma.appSetting.findMany({
      select: { key: true, value: true },
    });
    return new Map(rows.map((row) => [row.key, row.value] as const));
  } catch {
    // Never let the optimisation change behaviour: the caller's `readOne` runs next and
    // reports the real error (or the real value) exactly as it did before.
    return null;
  }
}

function readSharedTtl(): number {
  const parsed = Number(process.env.SETTINGS_SNAPSHOT_TTL_MS);
  return Number.isFinite(parsed) && parsed >= 0 ? parsed : 5000;
}

function trimSnapshots(): void {
  while (snapshots.size > maxSettingsSnapshots) {
    const oldestRequestId = snapshots.keys().next().value;
    if (oldestRequestId === undefined) {
      return;
    }
    snapshots.delete(oldestRequestId);
  }
}
