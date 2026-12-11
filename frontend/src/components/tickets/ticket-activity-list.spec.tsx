// @vitest-environment jsdom
import { cleanup, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { TicketActivityList } from "@/components/tickets/ticket-activity-list";

vi.mock("react-i18next", () => ({
  useTranslation: () => ({ t: (key: string) => key, i18n: { language: "bs" } }),
}));

afterEach(cleanup);

/*
  W3.74 (`BA-clog-10`): the history panel reads a bounded page. When older edits
  exist, the panel says so instead of presenting the newest page as the history.
*/

const historyEntry = {
  id: "row-1",
  createdAt: "2026-12-22T09:00:00.000Z",
  actorUserId: "user-1",
  actorName: "Amra Hodžić",
  actorType: "user" as const,
  actorSubject: "user-1",
  actorDeleted: false,
  actorLabelErased: false,
  changes: [{ field: "status" as const, from: "OPEN", to: "IN_PROGRESS" }],
};

const noNames: ReadonlyMap<string, string> = new Map();

describe("TicketActivityList history truncation (W3.74)", () => {
  it("says the history is a window when older edits exist", () => {
    render(
      <TicketActivityList
        messages={[]}
        history={[historyEntry]}
        publicEntries={[]}
        historyTruncated
        isStaff
        authorNames={noNames}
      />,
    );

    expect(screen.getByTestId("ticket-history-truncated").textContent).toBe(
      "tickets.activity.historyTruncated",
    );
  });

  it("stays quiet when the page is the whole history", () => {
    render(
      <TicketActivityList
        messages={[]}
        history={[historyEntry]}
        publicEntries={[]}
        isStaff
        authorNames={noNames}
      />,
    );

    expect(screen.queryByTestId("ticket-history-truncated")).toBeNull();
  });

  it("does not tell a requester about a staff-only history window", () => {
    render(
      <TicketActivityList
        messages={[]}
        history={[historyEntry]}
        publicEntries={[]}
        historyTruncated
        isStaff={false}
        authorNames={noNames}
      />,
    );

    expect(screen.queryByTestId("ticket-history-truncated")).toBeNull();
  });
});
