// @vitest-environment jsdom
import { act, renderHook, waitFor } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { useConfigVersions } from "@/lib/config-versions/use-config-versions";
import { ApiError } from "@/services/api";
import {
  listConfigVersions,
  type ConfigVersion,
  type ConfigVersionPage,
} from "@/services/config-versions-api";

vi.mock("@/services/config-versions-api", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/services/config-versions-api")>();
  return { ...actual, listConfigVersions: vi.fn() };
});

const version = (id: string, versionNumber: number): ConfigVersion => ({
  id,
  version: versionNumber,
  status: "ACTIVE",
  releaseNotes: null,
  createdByUserId: null,
  activatedAt: null,
  createdAt: "2026-10-19T00:00:00.000Z",
  updatedAt: "2026-10-19T00:00:00.000Z",
  rollbackOfVersion: null,
});

const page = (
  items: readonly ConfigVersion[],
  nextCursor: string | null = null,
): ConfigVersionPage => ({
  items,
  hasMore: nextCursor !== null,
  nextCursor,
});

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (reason: unknown) => void;
  const promise = new Promise<T>((done, fail) => {
    resolve = done;
    reject = fail;
  });
  return { promise, resolve, reject };
}

describe("useConfigVersions", () => {
  beforeEach(() => vi.clearAllMocks());

  it("retains the last successful snapshot when a refresh fails", async () => {
    vi.mocked(listConfigVersions)
      .mockResolvedValueOnce(page([version("v1", 1)]))
      .mockRejectedValueOnce(new ApiError(503, "UNAVAILABLE", "offline", "request-7"));
    const { result } = renderHook(() => useConfigVersions(true));

    await waitFor(() => expect(result.current.versions).toHaveLength(1));
    await act(async () => {
      await result.current.load();
    });

    expect(result.current.versions.map(({ id }) => id)).toEqual(["v1"]);
    expect(result.current.errorKey).not.toBeNull();
    expect(result.current.requestId).toBe("request-7");
    expect(result.current.isRefreshing).toBe(false);
  });

  it("allows only the latest overlapping request to update the snapshot and loading state", async () => {
    const first = deferred<ConfigVersionPage>();
    const second = deferred<ConfigVersionPage>();
    vi.mocked(listConfigVersions)
      .mockReturnValueOnce(first.promise)
      .mockReturnValueOnce(second.promise);
    const { result } = renderHook(() => useConfigVersions(true));

    let latest!: Promise<void>;
    act(() => {
      latest = result.current.load();
    });
    await act(async () => {
      second.resolve(page([version("latest", 2)]));
      await latest;
    });
    expect(result.current.versions.map(({ id }) => id)).toEqual(["latest"]);
    expect(result.current.isLoading).toBe(false);

    await act(async () => {
      first.resolve(page([version("stale", 1)]));
      await first.promise;
    });
    expect(result.current.versions.map(({ id }) => id)).toEqual(["latest"]);
    expect(result.current.isLoading).toBe(false);
  });

  it("invalidates an in-flight request when the hook is disabled", async () => {
    const pending = deferred<ConfigVersionPage>();
    vi.mocked(listConfigVersions).mockReturnValueOnce(pending.promise);
    const { result, rerender } = renderHook(({ enabled }) => useConfigVersions(enabled), {
      initialProps: { enabled: true },
    });

    rerender({ enabled: false });
    expect(result.current.versions).toEqual([]);
    expect(result.current.isLoading).toBe(false);

    await act(async () => {
      pending.resolve(page([version("stale", 1)]));
      await pending.promise;
    });
    expect(result.current.versions).toEqual([]);
  });

  /*
   * W3.67 (`BA-config-versioning-15`): the list is one page now, so the hook has to
   * append exactly once and keep `hasMore`/`nextCursor` in step with what the server
   * said. Two failure modes matter: a duplicate row (the cursor is inclusive by
   * accident) and a stale "load more" overwriting a newer refresh.
   */
  it("appends the next page once and stops when the server says so", async () => {
    vi.mocked(listConfigVersions)
      .mockResolvedValueOnce(page([version("v3", 3), version("v2", 2)], "2"))
      .mockResolvedValueOnce(page([version("v2", 2), version("v1", 1)]));
    const { result } = renderHook(() => useConfigVersions(true));

    await waitFor(() => expect(result.current.versions).toHaveLength(2));
    expect(result.current.hasMore).toBe(true);

    await act(async () => {
      await result.current.loadMore();
    });

    // v2 arrives twice if the cursor is inclusive; the hook keeps one copy.
    expect(result.current.versions.map(({ id }) => id)).toEqual(["v3", "v2", "v1"]);
    expect(result.current.hasMore).toBe(false);
    expect(result.current.nextCursor).toBeNull();
    expect(vi.mocked(listConfigVersions)).toHaveBeenLastCalledWith({ cursor: "2" });
  });

  it("does not append a page that was requested before a refresh completed", async () => {
    const more = deferred<ConfigVersionPage>();
    vi.mocked(listConfigVersions)
      .mockResolvedValueOnce(page([version("v2", 2)], "2"))
      .mockResolvedValueOnce(more.promise)
      .mockResolvedValueOnce(page([version("v9", 9)]));
    const { result } = renderHook(() => useConfigVersions(true));

    await waitFor(() => expect(result.current.versions).toHaveLength(1));
    let stale!: Promise<void>;
    act(() => {
      stale = result.current.loadMore();
    });
    await act(async () => {
      await result.current.load();
    });
    expect(result.current.versions.map(({ id }) => id)).toEqual(["v9"]);

    await act(async () => {
      more.resolve(page([version("v1", 1)]));
      await stale;
    });
    // The refresh won: the older page must not be glued onto the fresh list.
    expect(result.current.versions.map(({ id }) => id)).toEqual(["v9"]);
  });
});
