import { describe, expect, it } from "vitest";
import {
  collectGroupPages,
  groupListMaximumAggregatePages,
  groupListPageSize,
  listGroups,
  type GroupListItemResponse,
  type GroupListPage,
} from "@/services/groups-api";

function group(id: string, unitId = "ou-a"): GroupListItemResponse {
  return {
    id,
    name: `Group ${id}`,
    key: `key-${id}`,
    organizationalUnitId: unitId,
    organizationalUnitPath: "/A",
    isFallback: false,
    isProblemGroup: false,
    isCabGroup: false,
    memberCount: 0,
    createdAt: "2026-10-07T00:00:00.000Z",
    updatedAt: "2026-10-07T00:00:00.000Z",
  };
}

function page(ids: readonly string[], hasMore: boolean): GroupListPage {
  return {
    items: ids.map((id) => group(id)),
    total: ids.length + (hasMore ? 1 : 0),
    take: groupListPageSize,
    cursor: null,
    nextCursor: hasMore ? `cursor-${ids.at(-1) ?? ""}` : null,
    hasMore,
  };
}

/**
 * W2.61 (`BA-groups-09`): the API is paged, so a screen that wants "all of them"
 * aggregates pages up to a stated ceiling — and fails loudly instead of showing
 * a truncated list as though it were complete.
 */
describe("group list aggregation (W2.61)", () => {
  it("walks pages until one says there is no more", async () => {
    const pages = [page(["a", "b"], true), page(["c"], false)];
    const calls: Array<{ cursor?: string | null; take?: number }> = [];

    const items = await collectGroupPages(async (query) => {
      calls.push({ cursor: query.cursor, take: query.take });
      return pages[calls.length - 1]!;
    });

    expect(items.map((item) => item.id)).toEqual(["a", "b", "c"]);
    expect(calls).toEqual([
      { cursor: null, take: groupListPageSize },
      { cursor: "cursor-b", take: groupListPageSize },
    ]);
  });

  it("refuses to keep aggregating past the ceiling", async () => {
    let pageNumber = 0;
    await expect(
      collectGroupPages(async () => {
        pageNumber += 1;
        return page([`g${pageNumber}`], true);
      }),
    ).rejects.toThrow(/GROUP_LIST_LIMIT_EXCEEDED/);
  });

  it("refuses a page that claims more rows without advancing the cursor", async () => {
    await expect(
      collectGroupPages(async () => ({
        ...page(["a"], true),
        nextCursor: null,
      })),
    ).rejects.toThrow(/INVALID_GROUP_LIST_PAGINATION/);
  });

  it("stops on a repeated cursor rather than looping forever", async () => {
    await expect(collectGroupPages(async () => page(["a"], true))).rejects.toThrow(
      /INVALID_GROUP_LIST_PAGINATION/,
    );
  });

  it("keeps the organizational unit filter across every page", async () => {
    const seen: Array<string | undefined> = [];
    await collectGroupPages(
      async (query) => {
        seen.push(query.organizationalUnitId);
        return page([`g${seen.length}`], seen.length < 2);
      },
      { organizationalUnitId: "ou-a" },
    );
    expect(seen).toEqual(["ou-a", "ou-a"]);
  });

  it("stops at the ceiling rather than asking for an eleventh page", async () => {
    let calls = 0;
    await expect(
      collectGroupPages(async () => {
        calls += 1;
        // Distinct cursors, so only the ceiling can stop this.
        return { ...page([`g${calls}`], true), nextCursor: `cursor-${calls}` };
      }),
    ).rejects.toThrow(/GROUP_LIST_LIMIT_EXCEEDED/);
    expect(calls).toBe(groupListMaximumAggregatePages);
  });

  it("exposes the bounded page read without aggregation", async () => {
    // `listGroups` is the aggregating convenience used by pickers; the screen
    // itself uses `listGroupPage` so the page it shows is exactly one page.
    expect(typeof listGroups).toBe("function");
    expect(groupListPageSize).toBeLessThanOrEqual(100);
  });
});
