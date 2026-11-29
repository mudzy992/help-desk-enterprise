import { describe, expect, it } from "vitest";
import { ApiError } from "@/services/api";
import { mapGroupsError } from "./map-groups-error";

/**
 * W2.39 (`BA-groups-04`): the backend now answers `409 USER_NOT_ELIGIBLE` when the
 * account cannot hold membership (inactive, directory-deactivated, anonymized). The
 * screen must say that in the operator's language instead of the generic 409 text
 * ("this group still has dependencies"), which would be actively misleading.
 */
describe("mapGroupsError", () => {
  it("maps USER_NOT_ELIGIBLE to its own translated message", () => {
    const error = new ApiError(
      409,
      "USER_NOT_ELIGIBLE",
      "An inactive, directory-deactivated or anonymized account cannot join a group",
    );

    expect(mapGroupsError(error)).toBe("groups.errorMemberIneligible");
  });

  it("keeps the eligibility message even though 409 has a generic mapping", () => {
    // The 409 status maps to `errorDependencies` for deletes; the code must win.
    const error = new ApiError(409, "USER_NOT_ELIGIBLE", "forbidden by policy");

    expect(mapGroupsError(error)).not.toBe("groups.errorDependencies");
  });

  it("still falls back to the dependency message for an unknown 409", () => {
    expect(mapGroupsError(new ApiError(409, "SOMETHING_ELSE", "conflict"))).toBe(
      "groups.errorDependencies",
    );
  });

  it("maps FLAG_IN_USE to the flag message, not to the delete-dependency text", () => {
    // W2.40 (`BA-groups-05`): clearing `isProblemGroup`/`isCabGroup` is refused
    // while the group still carries work or is the last group of its kind. A
    // generic 409 would tell the operator the *delete* is blocked, which names
    // the wrong action in a dialog that never deletes anything.
    const error = new ApiError(409, "FLAG_IN_USE", "The flag cannot be cleared");

    expect(mapGroupsError(error)).toBe("groups.errorFlagInUse");
    expect(mapGroupsError(error)).not.toBe("groups.errorDependencies");
  });

  it("keeps the previous member-conflict mapping intact", () => {
    expect(mapGroupsError(new ApiError(409, "MEMBER_ALREADY_EXISTS", "exists"))).toBe(
      "groups.errorMemberExists",
    );
  });
});
