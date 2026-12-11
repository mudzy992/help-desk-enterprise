import type { TFunction } from "i18next";
import { describe, expect, it } from "vitest";
import {
  changeLogActorLabel,
  type ChangeLogActorLabelKeys,
} from "@/lib/change-log/change-log-actor-label";

/*
  W3.82 (`BA-clog-18`): the label used to be `actorDisplayName ?? "unknown actor"`,
  which turned a deleted account, a scheduler run and a pre-snapshot row into the
  same sentence. These cases pin the three facts apart, and pin that a name is
  never invented for a row that has none.
*/

// Real keys, so the spec also proves the keys the panels pass exist in the catalogue.
const keys: ChangeLogActorLabelKeys = {
  system: "routing.changeSystemActor",
  deleted: "routing.changeDeletedActor",
  deletedWithName: "routing.changeDeletedActorWithName",
  erased: "routing.changeErasedActor",
  unknown: "routing.changeUnknownActor",
  unknownWithName: "routing.changeUnknownActorWithName",
  nameless: "routing.changeNamelessActor",
};

// Interpolation only matters for the two variants that carry a name.
const t = ((key: string, options?: { name?: string }) =>
  options?.name === undefined ? key : `${key}:${options.name}`) as unknown as TFunction;

describe("changeLogActorLabel (W3.82)", () => {
  it("names a scheduler entry as the system, not as an unknown actor", () => {
    expect(
      changeLogActorLabel(
        {
          actorType: "system",
          actorDisplayName: null,
          actorDeleted: false,
          actorLabelErased: false,
        },
        keys,
        t,
      ),
    ).toBe("routing.changeSystemActor");
  });

  it("says the account is gone instead of calling the row system", () => {
    expect(
      changeLogActorLabel(
        {
          actorType: "user",
          actorDisplayName: null,
          actorDeleted: true,
          actorLabelErased: false,
        },
        keys,
        t,
      ),
    ).toBe("routing.changeDeletedActor");
  });

  it("keeps the frozen name of a deleted account and marks it as deleted", () => {
    expect(
      changeLogActorLabel(
        {
          actorType: "user",
          actorDisplayName: "Amra Hodžić",
          actorDeleted: true,
          actorLabelErased: false,
        },
        keys,
        t,
      ),
    ).toBe("routing.changeDeletedActorWithName:Amra Hodžić");
  });

  it("says a name was erased rather than printing the erasure marker as a name", () => {
    expect(
      changeLogActorLabel(
        {
          actorType: "user",
          actorDisplayName: "[erased]",
          actorDeleted: true,
          actorLabelErased: true,
        },
        keys,
        t,
      ),
    ).toBe("routing.changeErasedActor");
  });

  it("marks a legacy row as older than the snapshot, with and without a live name", () => {
    expect(
      changeLogActorLabel(
        {
          actorType: "unknown",
          actorDisplayName: "Živi account",
          actorDeleted: false,
          actorLabelErased: false,
        },
        keys,
        t,
      ),
    ).toBe("routing.changeUnknownActorWithName:Živi account");
    expect(
      changeLogActorLabel(
        {
          actorType: "unknown",
          actorDisplayName: null,
          actorDeleted: false,
          actorLabelErased: false,
        },
        keys,
        t,
      ),
    ).toBe("routing.changeUnknownActor");
  });

  it("shows the live name of a live account unchanged", () => {
    expect(
      changeLogActorLabel(
        {
          actorType: "user",
          actorDisplayName: "Amra Hodžić",
          actorDeleted: false,
          actorLabelErased: false,
        },
        keys,
        t,
      ),
    ).toBe("Amra Hodžić");
  });

  it("says the name is missing instead of inventing a deletion or an actor", () => {
    expect(
      changeLogActorLabel(
        {
          actorType: "user",
          actorDisplayName: "   ",
          actorDeleted: false,
          actorLabelErased: false,
        },
        keys,
        t,
      ),
    ).toBe("routing.changeNamelessActor");
  });

  it("does not claim a system actor when the response omits the kind", () => {
    // An older cached payload has no `actorType`; calling it "System" would be the
    // same lie the fallback used to tell.
    expect(changeLogActorLabel({ actorDisplayName: null }, keys, t)).toBe(
      "routing.changeUnknownActor",
    );
  });
});
