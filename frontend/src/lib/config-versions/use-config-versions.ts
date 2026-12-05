import { useCallback, useEffect, useRef, useState } from "react";
import {
  mapConfigVersionError,
  type ConfigVersionErrorKey,
} from "@/lib/config-versions/map-config-version-error";
import { readApiRequestId } from "@/lib/map-api-error";
import { listConfigVersions, type ConfigVersion } from "@/services/config-versions-api";

/**
 * W3.67 (`BA-config-versioning-15`): the list is a page now.
 *
 * `load()` refetches page one (refresh, or after an action changed a row); `loadMore()`
 * appends the page the server's cursor points at. Sequences are tracked separately so a
 * slow "load more" can never overwrite a newer refresh — the failure mode that makes an
 * operator see a version disappear and then reappear.
 */
export function useConfigVersions(enabled: boolean) {
  const [versions, setVersions] = useState<readonly ConfigVersion[]>([]);
  const [hasMore, setHasMore] = useState(false);
  const [nextCursor, setNextCursor] = useState<string | null>(null);
  const [isLoading, setIsLoading] = useState(true);
  const [isRefreshing, setIsRefreshing] = useState(false);
  const [isLoadingMore, setIsLoadingMore] = useState(false);
  const hasSuccessfulLoad = useRef(false);
  const requestSequence = useRef(0);
  const [errorKey, setErrorKey] = useState<ConfigVersionErrorKey | null>(null);
  const [requestId, setRequestId] = useState<string | null>(null);

  const load = useCallback(async () => {
    const sequence = ++requestSequence.current;
    if (!enabled) {
      hasSuccessfulLoad.current = false;
      setVersions([]);
      setHasMore(false);
      setNextCursor(null);
      setIsLoading(false);
      setIsRefreshing(false);
      setIsLoadingMore(false);
      setErrorKey(null);
      setRequestId(null);
      return;
    }

    const isRefresh = hasSuccessfulLoad.current;
    setIsLoading(!isRefresh);
    setIsRefreshing(isRefresh);
    setIsLoadingMore(false);
    setErrorKey(null);
    setRequestId(null);
    try {
      const page = await listConfigVersions();
      if (sequence !== requestSequence.current) return;
      setVersions(page.items);
      setHasMore(page.hasMore);
      setNextCursor(page.nextCursor);
      hasSuccessfulLoad.current = true;
    } catch (error) {
      if (sequence !== requestSequence.current) return;
      // A refresh failure must not destroy the operator's last useful snapshot.
      setErrorKey(mapConfigVersionError(error));
      setRequestId(readApiRequestId(error));
    } finally {
      if (sequence === requestSequence.current) {
        setIsLoading(false);
        setIsRefreshing(false);
      }
    }
  }, [enabled]);

  const loadMore = useCallback(async () => {
    if (!enabled || nextCursor === null) return;
    const sequence = requestSequence.current;
    setIsLoadingMore(true);
    setErrorKey(null);
    setRequestId(null);
    try {
      const page = await listConfigVersions({ cursor: nextCursor });
      // A refresh started while this page was in flight wins: its result supersedes
      // this one, and appending now would duplicate rows.
      if (sequence !== requestSequence.current) return;
      setVersions((current) => {
        const known = new Set(current.map((version) => version.id));
        return [...current, ...page.items.filter((version) => !known.has(version.id))];
      });
      setHasMore(page.hasMore);
      setNextCursor(page.nextCursor);
    } catch (error) {
      if (sequence !== requestSequence.current) return;
      setErrorKey(mapConfigVersionError(error));
      setRequestId(readApiRequestId(error));
    } finally {
      if (sequence === requestSequence.current) setIsLoadingMore(false);
    }
  }, [enabled, nextCursor]);

  useEffect(() => {
    void load();
    return () => {
      // Invalidates an in-flight answer on dependency change and unmount.
      requestSequence.current += 1;
    };
  }, [load]);

  return {
    versions,
    hasMore,
    nextCursor,
    isLoadingMore,
    isLoading,
    isRefreshing,
    errorKey,
    requestId,
    setErrorKey,
    setRequestId,
    load,
    loadMore,
  };
}
