import { UsersRound } from "lucide-react";
import { useCallback, useEffect, useRef, useState } from "react";
import { AdminConfigChangedBanner } from "@/components/admin/admin-config-changed-banner";
import { useAdminConfigLiveRefresh } from "@/lib/realtime/use-admin-config-live-refresh";
import { useTranslation } from "react-i18next";
import { useSearchParams } from "react-router-dom";
import { parseAdminGroupsOrganizationalUnitFilter } from "@/lib/admin/parse-admin-tab";
import { GroupsPanel } from "@/components/groups/groups-panel";
import { ApiErrorText } from "@/components/ui/api-error-text";
import { Button } from "@/components/ui/button";
import { Card, CardHeader } from "@/components/ui/card";
import { controlCompactClassName } from "@/components/ui/control";
import { PageHeader, brandCrumb } from "@/components/layout/page-header";
import { PanelSkeleton } from "@/components/ui/skeleton";
import { PartialResourceError } from "@/components/ui/partial-resource-error";
import { usePartialResource } from "@/lib/async/use-partial-resource";
import { useDirectory } from "@/lib/directory/use-directory";
import { countRoutingRulesByGroup } from "@/lib/groups/count-routing-rules-by-group";
import { mapGroupsError, type GroupsErrorKey } from "@/lib/groups/map-groups-error";
import { mapApiError, readApiRequestId, type ApiErrorKey } from "@/lib/map-api-error";
import { permissionKeys } from "@/lib/session/permission-keys";
import { useSessionCapabilities } from "@/lib/session/use-session-capabilities";
import { flattenOriginUnitOptions } from "@/lib/tickets/ticket-display";
import {
  createGroup,
  groupListPageSize,
  listGroupPage,
  type GroupListItemResponse,
} from "@/services/groups-api";
import { listRoutingRules } from "@/services/routing-api";

interface GroupsPageProperties {
  readonly embedded?: boolean;
}

export function GroupsPage({ embedded = false }: GroupsPageProperties) {
  const { t } = useTranslation();
  const [searchParams] = useSearchParams();
  const directory = useDirectory();
  const { hasPermission } = useSessionCapabilities();
  const canWrite = hasPermission(permissionKeys.groupManage);
  /*
    W2.61 (`BA-groups-09`): the screen reads one page at a time and says how many
    there are in total. It never asks the API for "everything": the page it shows
    is what the request returned, and "load more" appends the next page.
  */
  const [groups, setGroups] = useState<readonly GroupListItemResponse[]>([]);
  const [totalGroups, setTotalGroups] = useState(0);
  const [nextCursor, setNextCursor] = useState<string | null>(null);
  const [isLoadingMore, setIsLoadingMore] = useState(false);
  const loadRoutingRuleCounts = useCallback(
    async () => countRoutingRulesByGroup(await listRoutingRules()),
    [],
  );
  const routingRuleCounts = usePartialResource<ReadonlyMap<string, number>, ApiErrorKey>({
    load: loadRoutingRuleCounts,
    mapError: mapApiError,
  });
  const [filterUnitId, setFilterUnitId] = useState(() =>
    parseAdminGroupsOrganizationalUnitFilter(searchParams),
  );
  const [isLoading, setIsLoading] = useState(true);
  const [errorKey, setErrorKey] = useState<GroupsErrorKey | null>(null);
  const [requestId, setRequestId] = useState<string | null>(null);
  const [showCreateForm, setShowCreateForm] = useState(false);
  const [createPending, setCreatePending] = useState(false);
  const originUnits = flattenOriginUnitOptions(directory.tree);

  const reload = useCallback(async () => {
    setIsLoading(true);
    setErrorKey(null);
    setRequestId(null);
    try {
      const page = await listGroupPage({
        ...(filterUnitId.length > 0 ? { organizationalUnitId: filterUnitId } : {}),
        take: groupListPageSize,
      });
      setGroups(page.items);
      setTotalGroups(page.total);
      setNextCursor(page.nextCursor);
    } catch (error) {
      setGroups([]);
      setTotalGroups(0);
      setNextCursor(null);
      setErrorKey(mapGroupsError(error));
      setRequestId(readApiRequestId(error));
    } finally {
      setIsLoading(false);
    }
  }, [filterUnitId]);

  const loadMore = useCallback(async () => {
    if (nextCursor === null || isLoadingMore) {
      return;
    }
    setIsLoadingMore(true);
    setErrorKey(null);
    setRequestId(null);
    try {
      const page = await listGroupPage({
        ...(filterUnitId.length > 0 ? { organizationalUnitId: filterUnitId } : {}),
        take: groupListPageSize,
        cursor: nextCursor,
      });
      setGroups((current) => [...current, ...page.items]);
      setTotalGroups(page.total);
      setNextCursor(page.nextCursor);
    } catch (error) {
      setErrorKey(mapGroupsError(error));
      setRequestId(readApiRequestId(error));
    } finally {
      setIsLoadingMore(false);
    }
  }, [filterUnitId, isLoadingMore, nextCursor]);

  useEffect(() => {
    void reload();
  }, [reload]);

  const containerRef = useRef<HTMLElement>(null);
  const live = useAdminConfigLiveRefresh({
    domains: ["groups", "routing"],
    reload,
    containerRef,
  });

  useEffect(() => {
    const organizationalUnitIdFromUrl = parseAdminGroupsOrganizationalUnitFilter(searchParams);
    if (organizationalUnitIdFromUrl.length > 0) {
      setFilterUnitId(organizationalUnitIdFromUrl);
    }
  }, [searchParams]);

  const handleCreate = async (input: {
    readonly name: string;
    readonly organizationalUnitId: string;
    readonly isFallback: boolean;
    readonly isProblemGroup: boolean;
    readonly isCabGroup: boolean;
  }) => {
    setCreatePending(true);
    setErrorKey(null);
    setRequestId(null);
    try {
      await createGroup(input);
      setShowCreateForm(false);
      await reload();
    } catch (error) {
      setErrorKey(mapGroupsError(error));
      setRequestId(readApiRequestId(error));
    } finally {
      setCreatePending(false);
    }
  };

  return (
    <section ref={containerRef}>
      <AdminConfigChangedBanner
        pending={live.pending}
        onRefresh={live.refreshNow}
        onDismiss={live.dismiss}
      />
      {embedded ? null : (
        <PageHeader
          crumbs={[brandCrumb, t("navigation.groups")]}
          title={t("groups.title")}
          subtitle={t("groups.subtitle")}
        />
      )}
      <Card>
        <CardHeader
          title={t("groups.heading")}
          subtitle={t("groups.intro")}
          actions={
            <div className="flex flex-wrap items-center gap-2">
              <select
                className={`${controlCompactClassName} min-w-44`}
                value={filterUnitId}
                onChange={(event) => setFilterUnitId(event.target.value)}
                aria-label={t("groups.filterUnit")}
              >
                <option value="">{t("groups.filterAllUnits")}</option>
                {originUnits.map((unit) => (
                  <option key={unit.id} value={unit.id}>
                    {unit.label}
                  </option>
                ))}
              </select>
              {canWrite ? (
                <Button type="button" size="sm" onClick={() => setShowCreateForm(true)}>
                  <UsersRound size={14} />
                  {t("groups.create")}
                </Button>
              ) : null}
            </div>
          }
        />
        <div className="px-4 py-3.5">
          {isLoading || directory.isLoading ? (
            <PanelSkeleton className="mt-0" label={t("groups.heading")} />
          ) : errorKey ? (
            <ApiErrorText messageKey={errorKey} requestId={requestId} />
          ) : (
            <>
              {routingRuleCounts.errorKey ? (
                <PartialResourceError
                  messageKey={routingRuleCounts.errorKey}
                  requestId={routingRuleCounts.requestId}
                  retry={routingRuleCounts.retry}
                />
              ) : null}
              <GroupsPanel
                groups={groups}
                totalGroups={totalGroups}
                hasMoreGroups={nextCursor !== null}
                loadingMoreGroups={isLoadingMore}
                onLoadMoreGroups={() => void loadMore()}
                routingRuleCounts={routingRuleCounts.data}
                originUnits={originUnits}
                users={directory.users}
                canWrite={canWrite}
                showCreateForm={showCreateForm}
                createPending={createPending}
                onCreate={() => setShowCreateForm(true)}
                onCancelCreate={() => setShowCreateForm(false)}
                onSubmitCreate={handleCreate}
                onChanged={reload}
              />
            </>
          )}
        </div>
      </Card>
    </section>
  );
}
