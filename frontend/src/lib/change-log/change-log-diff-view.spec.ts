import { describe, expect, it } from "vitest";
import { changeLogDiffPath, changeLogDiffSides } from "./change-log-diff-view";

/*
  W3.17 (`BA-clog-01`). A row may carry a real `null` on either side; only the
  operation says whether that side exists at all.
*/
describe("changeLogDiffSides", () => {
  it("hides the side an add never had, even when the new value is null", () => {
    expect(changeLogDiffSides({ op: "add", path: "a", after: null })).toEqual({
      before: { present: false, value: undefined },
      after: { present: true, value: null },
    });
  });

  it("hides the side a remove no longer has, even when the old value was null", () => {
    expect(changeLogDiffSides({ op: "remove", path: "a", before: null })).toEqual({
      before: { present: true, value: null },
      after: { present: false, value: undefined },
    });
  });

  it("keeps both sides for a replacement of null", () => {
    expect(changeLogDiffSides({ op: "replace", path: "a", before: 1, after: null })).toEqual({
      before: { present: true, value: 1 },
      after: { present: true, value: null },
    });
  });

  it("shows both sides for a legacy row, which cannot say which one was missing", () => {
    expect(changeLogDiffSides({ path: "a", before: null, after: 1 })).toEqual({
      before: { present: true, value: null },
      after: { present: true, value: 1 },
    });
  });

  it("labels the root of the value so a whole-value change is not a blank cell", () => {
    expect(changeLogDiffPath({ op: "replace", path: "", before: {}, after: [] })).toBe("$");
    expect(changeLogDiffPath({ op: "add", path: "a.b", after: {} })).toBe("a.b");
  });
});
