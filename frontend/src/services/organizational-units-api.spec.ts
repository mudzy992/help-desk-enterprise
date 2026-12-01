import { beforeEach, describe, expect, it, vi } from "vitest";
import { apiRequest } from "@/services/api";
import {
  listOrganizationalUnitUsers,
  organizationalUnitUserPageBudget,
  organizationalUnitUserPageSize,
} from "@/services/organizational-units-api";

vi.mock("@/services/api", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/services/api")>();
  return { ...actual, apiRequest: vi.fn() };
});

function user(index: number) {
  return {
    id: `user-${index}`,
    email: `user-${index}@example.test`,
    displayName: `User ${index}`,
    organizationalUnitId: "ou-it",
  };
}

describe("organizational unit user pages (W2.63)", () => {
  beforeEach(() => {
    vi.mocked(apiRequest).mockReset();
  });

  it("asks for one page with the bounded page size", async () => {
    vi.mocked(apiRequest).mockResolvedValue({
      items: [user(1)],
      total: 1,
      hasMore: false,
      nextCursor: null,
    });
    const result = await listOrganizationalUnitUsers("ou-it");
    expect(result).toEqual({ users: [user(1)], total: 1, truncated: false });
    expect(vi.mocked(apiRequest).mock.calls[0][0]).toBe(
      `/organizational-units/ou-it/users?take=${organizationalUnitUserPageSize}`,
    );
  });

  it("walks the cursor until the last page", async () => {
    vi.mocked(apiRequest)
      .mockResolvedValueOnce({
        items: [user(1), user(2)],
        total: 3,
        hasMore: true,
        nextCursor: "cursor-2",
      })
      .mockResolvedValueOnce({
        items: [user(3)],
        total: 3,
        hasMore: false,
        nextCursor: null,
      });
    const result = await listOrganizationalUnitUsers("ou-it");
    expect(result.users.map((entry) => entry.id)).toEqual(["user-1", "user-2", "user-3"]);
    expect(result.truncated).toBe(false);
    expect(vi.mocked(apiRequest).mock.calls[1][0]).toContain("cursor=cursor-2");
  });

  it("reads a stack that still answers with a bare array", async () => {
    vi.mocked(apiRequest).mockResolvedValue([user(1), user(2)]);
    const result = await listOrganizationalUnitUsers("ou-it");
    expect(result).toEqual({ users: [user(1), user(2)], total: 2, truncated: false });
    expect(vi.mocked(apiRequest)).toHaveBeenCalledTimes(1);
  });

  it("stops and reports a truncated walk when the budget runs out", async () => {
    vi.mocked(apiRequest).mockResolvedValue({
      items: [user(1)],
      total: 10_000,
      hasMore: true,
      nextCursor: "always-more",
    });
    const result = await listOrganizationalUnitUsers("ou-it");
    expect(result.truncated).toBe(true);
    expect(result.users).toHaveLength(organizationalUnitUserPageBudget);
    expect(vi.mocked(apiRequest)).toHaveBeenCalledTimes(organizationalUnitUserPageBudget);
  });

  it("stops instead of re-reading when a page claims more but names no cursor", async () => {
    vi.mocked(apiRequest).mockResolvedValue({
      items: [user(1)],
      total: 2,
      hasMore: true,
      nextCursor: null,
    });
    const result = await listOrganizationalUnitUsers("ou-it");
    expect(result.truncated).toBe(true);
    expect(vi.mocked(apiRequest)).toHaveBeenCalledTimes(1);
  });
});
