import type { TFunction } from "i18next";
import { describe, expect, it } from "vitest";
import { describeHistoryActivity } from "@/lib/tickets/describe-ticket-activity";
import type { TicketHistoryEntry } from "@/services/tickets-context-api";

/*
  W3.82 (`BA-clog-18`): the ticket timeline used to print "System" for every entry
  whose actor name was null, and "Unknown user" whenever the id was still there.
  Both guesses are wrong in both directions: a scheduler entry has no name *and*
  no id, a deleted account has no name but had one at write time, and a row older
  than the actor snapshot may have neither. The response now says which it is.
*/

// Only the keys the timeline can reach; interpolation is echoed back.
const t = ((key: string, options?: { name?: string }) =>
  options?.name === undefined ? key : `${key}:${options.name}`) as unknown as TFunction;

function entry(overrides: Partial<TicketHistoryEntry> = {}): TicketHistoryEntry {
  return {
    id: "row-1",
    createdAt: "2026-12-22T09:00:00.000Z",
    actorUserId: "user-1",
    actorName: "Amra Hodžić",
    actorType: "user",
    actorSubject: "user-1",
    actorDeleted: false,
    actorLabelErased: false,
    changes: [{ field: "status", from: "OPEN", to: "IN_PROGRESS" }],
    ...overrides,
  };
}

describe("describeHistoryActivity actor kinds (W3.82)", () => {
  it("shows the live name of the agent who made the edit", () => {
    expect(describeHistoryActivity(entry(), t).actor).toBe("Amra Hodžić");
  });

  it("names the system for a row the scheduler wrote", () => {
    const item = describeHistoryActivity(
      entry({ actorType: "system", actorUserId: null, actorName: null, actorSubject: null }),
      t,
    );

    expect(item.actor).toBe("tickets.activity.system");
  });

  it("marks a deleted account as deleted, with the name frozen at write time", () => {
    const item = describeHistoryActivity(
      entry({ actorUserId: null, actorDeleted: true, actorSubject: "user-9" }),
      t,
    );

    expect(item.actor).toBe("tickets.activity.deletedActorWithName:Amra Hodžić");
  });

  it("marks a legacy row as older than the snapshot instead of as the system", () => {
    const named = describeHistoryActivity(entry({ actorType: "unknown" }), t);
    const nameless = describeHistoryActivity(
      entry({ actorType: "unknown", actorUserId: null, actorName: null }),
      t,
    );

    expect(named.actor).toBe("tickets.activity.unknownActorWithName:Amra Hodžić");
    expect(nameless.actor).toBe("tickets.activity.unknownActor");
  });

  it("says a name was erased rather than showing the erasure marker", () => {
    const item = describeHistoryActivity(
      entry({ actorName: "[erased]", actorLabelErased: true, actorDeleted: true }),
      t,
    );

    expect(item.actor).toBe("tickets.activity.erasedActor");
  });

  it("keeps the three kinds apart from one another", () => {
    const actors = [
      describeHistoryActivity(entry({ actorType: "system", actorName: null }), t).actor,
      describeHistoryActivity(entry({ actorDeleted: true, actorName: null }), t).actor,
      describeHistoryActivity(entry({ actorType: "unknown", actorName: null }), t).actor,
      describeHistoryActivity(entry({ actorType: "user", actorName: null }), t).actor,
    ];

    expect(new Set(actors).size).toBe(4);
  });
});
