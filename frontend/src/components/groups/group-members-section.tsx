import { useCallback, useEffect, useMemo, useState } from "react";
import { useTranslation } from "react-i18next";
import { ApiErrorText } from "@/components/ui/api-error-text";
import { Button } from "@/components/ui/button";
import { controlCompactClassName } from "@/components/ui/control";
import type { DirectoryUser } from "@/lib/directory/use-directory";
import { mapGroupsError, type GroupsErrorKey } from "@/lib/groups/map-groups-error";
import { readApiRequestId } from "@/lib/map-api-error";
import { useUserRoleScopeSummaries } from "@/lib/users/use-user-role-scope-summaries";
import {
  addGroupMember,
  groupListPageSize,
  listGroupMembersPage,
  removeGroupMember,
  type GroupResponse,
} from "@/services/groups-api";

interface GroupMembersSectionProperties {
  readonly group: GroupResponse;
  readonly users: readonly DirectoryUser[];
  readonly canWrite: boolean;
  readonly onChanged: (group: GroupResponse) => void;
}

export function GroupMembersSection({
  group,
  users,
  canWrite,
  onChanged,
}: GroupMembersSectionProperties) {
  const { t } = useTranslation();
  const [selectedUserId, setSelectedUserId] = useState("");
  const [pendingUserId, setPendingUserId] = useState<string | null>(null);
  const [errorKey, setErrorKey] = useState<GroupsErrorKey | null>(null);
  const [requestId, setRequestId] = useState<string | null>(null);
  /*
    W2.61 (`BA-groups-09`): the group response carries only a preview, so the
    section shows that preview and walks the rest through the paged members read.
    A group with thousands of members is never materialized in one response.
  */
  const [extraMembers, setExtraMembers] = useState<GroupResponse["members"]>([]);
  const [nextMemberCursor, setNextMemberCursor] = useState<string | null>(null);
  const [membersComplete, setMembersComplete] = useState(false);
  const [isLoadingMembers, setIsLoadingMembers] = useState(false);
  const members = useMemo(
    () => [...group.members, ...extraMembers],
    [extraMembers, group.members],
  );
  useEffect(() => {
    setExtraMembers([]);
    setNextMemberCursor(null);
    // A preview shorter than the count means the rest is loadable.
    setMembersComplete(group.members.length >= group.memberCount);
  }, [group.id, group.memberCount, group.members]);
  const hasMoreMembers = !membersComplete;
  const loadMoreMembers = useCallback(async () => {
    if (isLoadingMembers || membersComplete) {
      return;
    }
    setIsLoadingMembers(true);
    setErrorKey(null);
    setRequestId(null);
    try {
      const page = await listGroupMembersPage(group.id, {
        take: groupListPageSize,
        cursor: nextMemberCursor,
      });
      // The first request has no cursor, so it repeats the preview; merging by
      // id keeps the list monotonic instead of showing those rows twice.
      setExtraMembers((current) => {
        const known = new Set([...group.members, ...current].map((member) => member.id));
        return [...current, ...page.items.filter((member) => !known.has(member.id))];
      });
      setNextMemberCursor(page.nextCursor);
      if (!page.hasMore) {
        setMembersComplete(true);
      }
    } catch (error) {
      setErrorKey(mapGroupsError(error));
      setRequestId(readApiRequestId(error));
    } finally {
      setIsLoadingMembers(false);
    }
  }, [group.id, group.members, isLoadingMembers, membersComplete, nextMemberCursor]);
  const availableUsers = users.filter(
    (user) => !members.some((member) => member.userId === user.id),
  );
  const availableUserIds = useMemo(() => availableUsers.map((user) => user.id), [availableUsers]);
  const roleScopeSummaries = useUserRoleScopeSummaries(availableUserIds);

  const mutate = async (operation: () => Promise<GroupResponse>) => {
    setErrorKey(null);
    setRequestId(null);
    try {
      const updated = await operation();
      onChanged(updated);
    } catch (error) {
      setErrorKey(mapGroupsError(error));
      setRequestId(readApiRequestId(error));
    }
  };

  return (
    <div className="grid gap-2 border-t border-border/70 pt-3">
      <p className="text-[12px] font-semibold text-foreground">{t("groups.members.heading")}</p>
      {errorKey ? <ApiErrorText messageKey={errorKey} requestId={requestId} /> : null}
      {roleScopeSummaries.errorKey ? (
        <div className="flex flex-wrap items-center gap-2">
          <ApiErrorText
            messageKey={roleScopeSummaries.errorKey}
            requestId={roleScopeSummaries.requestId}
          />
          <Button
            type="button"
            size="xs"
            variant="outline"
            onClick={() => void roleScopeSummaries.retry()}
          >
            {t("ui.retry")}
          </Button>
        </div>
      ) : null}
      {members.length === 0 ? (
        <p className="text-[11px] text-muted-foreground">{t("groups.members.empty")}</p>
      ) : (
        <ul className="grid gap-1">
          {members.map((member) => (
            <li
              key={member.id}
              className="flex items-center justify-between gap-2 rounded-lg bg-elevated/40 px-2 py-1.5 text-[12px]"
            >
              <span>
                {member.displayName}
                <span className="ml-1 text-muted-foreground">({member.email})</span>
              </span>
              {canWrite ? (
                <Button
                  type="button"
                  size="xs"
                  variant="outline"
                  disabled={pendingUserId !== null}
                  onClick={() => {
                    setPendingUserId(member.userId);
                    void mutate(() => removeGroupMember(group.id, member.userId)).finally(() =>
                      setPendingUserId(null),
                    );
                  }}
                >
                  {pendingUserId === member.userId
                    ? t("groups.members.removing")
                    : t("groups.members.remove")}
                </Button>
              ) : null}
            </li>
          ))}
        </ul>
      )}
      {hasMoreMembers ? (
        <div className="flex flex-wrap items-center gap-2">
          <span className="text-[11px] text-muted-foreground">
            {t("groups.members.showingCount", {
              shown: members.length,
              total: group.memberCount,
            })}
          </span>
          <Button
            type="button"
            size="xs"
            variant="outline"
            disabled={isLoadingMembers}
            onClick={() => void loadMoreMembers()}
          >
            {isLoadingMembers ? t("ui.loading") : t("groups.members.loadMore")}
          </Button>
        </div>
      ) : null}
      {canWrite ? (
        <div className="flex flex-wrap items-center gap-2">
          <select
            className={`${controlCompactClassName} min-w-48`}
            value={selectedUserId}
            onChange={(event) => setSelectedUserId(event.target.value)}
            aria-label={t("groups.members.addSelect")}
          >
            <option value="">{t("groups.members.addSelect")}</option>
            {availableUsers.map((user) => {
              const roleScopeSummary = roleScopeSummaries.data.get(user.id);
              const scopeLabel =
                roleScopeSummary !== undefined && roleScopeSummary.length > 0
                  ? roleScopeSummary
                  : user.organizationalUnitPath;
              return (
                <option key={user.id} value={user.id}>
                  {user.displayName} · {scopeLabel}
                </option>
              );
            })}
          </select>
          <Button
            type="button"
            size="xs"
            disabled={
              selectedUserId.length === 0 ||
              pendingUserId !== null ||
              (roleScopeSummaries.data.size === 0 && roleScopeSummaries.errorKey !== null)
            }
            onClick={() => {
              setPendingUserId(selectedUserId);
              void mutate(() => addGroupMember(group.id, selectedUserId))
                .then(() => setSelectedUserId(""))
                .finally(() => setPendingUserId(null));
            }}
          >
            {pendingUserId === selectedUserId
              ? t("groups.members.adding")
              : t("groups.members.add")}
          </Button>
        </div>
      ) : null}
    </div>
  );
}
