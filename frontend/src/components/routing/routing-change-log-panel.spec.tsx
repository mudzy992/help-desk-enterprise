// @vitest-environment jsdom
import { cleanup, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { RoutingChangeLogPanel } from "@/components/routing/routing-change-log-panel";
import type { RoutingChangeLogEntry } from "@/services/routing-api";

// `ScrollRegion` measures itself; jsdom has no ResizeObserver to do it with.
class ResizeObserverStub {
  observe(): void {}
  unobserve(): void {}
  disconnect(): void {}
}
vi.stubGlobal("ResizeObserver", ResizeObserverStub);

vi.mock("react-i18next", () => ({
  useTranslation: () => ({ t: (key: string) => key, i18n: { language: "bs" } }),
}));

afterEach(cleanup);

/*
  W3.75 (`BA-clog-11`): the server no longer casts the persisted diff — it says
  whether the row could be read. The panel must show that answer instead of an
  empty table, because "no changes" and "cannot read this row" look identical and
  mean opposite things.
*/

function entry(overrides: Partial<RoutingChangeLogEntry> = {}): RoutingChangeLogEntry {
  return {
    id: "row-1",
    entityType: "routing_rule",
    entityId: "rule-1",
    reason: "Set VPN target group",
    actorUserId: "user-1",
    actorDisplayName: "Amra Hodžić",
    actorType: "user",
    actorSubject: "user-1",
    actorDeleted: false,
    actorLabelErased: false,
    createdAt: "2026-12-22T09:00:00.000Z",
    diff: {
      action: "update",
      changes: [{ path: "/targetGroupId", before: null, after: "group-it" }],
    },
    diffStatus: "current",
    diffSealedReason: null,
    diffVersion: 2,
    diffDroppedEntries: 0,
    sequence: "42",
    requestId: "req-1",
    causationId: null,
    ...overrides,
  };
}

describe("RoutingChangeLogPanel diff readability (W3.75)", () => {
  it("renders the changes of a row it can read", () => {
    render(<RoutingChangeLogPanel entries={[entry()]} />);

    expect(screen.queryByTestId("routing-change-unreadable")).toBeNull();
    expect(screen.getByText("targetGroupId")).not.toBeNull();
  });

  it("says a row is from a newer build instead of pretending it is empty", () => {
    render(
      <RoutingChangeLogPanel
        entries={[entry({ diff: null, diffStatus: "unsupported", diffVersion: 3 })]}
      />,
    );

    expect(screen.getByTestId("routing-change-unreadable").textContent).toBe(
      "ui.changeLog.newerVersion",
    );
  });

  it("distinguishes a damaged row from a newer one", () => {
    render(
      <RoutingChangeLogPanel
        entries={[entry({ diff: null, diffStatus: "invalid", diffVersion: null })]}
      />,
    );

    expect(screen.getByTestId("routing-change-unreadable").textContent).toBe(
      "ui.changeLog.unreadable",
    );
  });

  it("says a retention policy removed the content, not that the row is broken", () => {
    render(
      <RoutingChangeLogPanel
        entries={[
          entry({
            diff: null,
            diffStatus: "sealed",
            diffSealedReason: "retention",
            diffVersion: 3,
          }),
        ]}
      />,
    );

    expect(screen.getByTestId("routing-change-unreadable").textContent).toBe(
      "ui.changeLog.sealedRetention",
    );
  });

  it("distinguishes an erasure from a retention policy", () => {
    render(
      <RoutingChangeLogPanel
        entries={[
          entry({ diff: null, diffStatus: "sealed", diffSealedReason: "erasure", diffVersion: 3 }),
        ]}
      />,
    );

    expect(screen.getByTestId("routing-change-unreadable").textContent).toBe(
      "ui.changeLog.sealedErasure",
    );
  });

  it("says how many entries were dropped when part of the row was unreadable", () => {
    render(<RoutingChangeLogPanel entries={[entry({ diffDroppedEntries: 2 })]} />);

    expect(screen.getByTestId("routing-change-dropped").textContent).toBe(
      "ui.changeLog.droppedEntries",
    );
    // The readable part is still shown: a dropped entry does not blank the row.
    expect(screen.getByText("targetGroupId")).not.toBeNull();
  });

  /*
    W3.82 (`BA-clog-18`): the panel read a null name as "unknown actor", so a
    deleted account, a scheduler run and a legacy row were one sentence. Three
    facts, three sentences — and never the same one twice.
  */
  it("says which kind of actor wrote the row", () => {
    render(
      <RoutingChangeLogPanel
        entries={[
          entry({
            id: "row-system",
            actorType: "system",
            actorUserId: null,
            actorDisplayName: null,
          }),
          entry({
            id: "row-deleted",
            actorUserId: null,
            actorSubject: "user-9",
            actorDisplayName: null,
            actorDeleted: true,
          }),
          entry({
            id: "row-legacy",
            actorType: "unknown",
            actorDisplayName: "Živi account",
            actorSubject: "user-7",
          }),
        ]}
      />,
    );

    expect(screen.getByText(/^routing\.changeSystemActor ·/)).not.toBeNull();
    expect(screen.getByText(/^routing\.changeDeletedActor ·/)).not.toBeNull();
    expect(screen.getByText(/^routing\.changeUnknownActorWithName ·/)).not.toBeNull();
    expect(screen.queryByText(/^routing\.changeUnknownActor ·/)).toBeNull();
  });
});
