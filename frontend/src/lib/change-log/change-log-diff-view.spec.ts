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

  /*
    W3.70 (`BA-clog-06`). The stored path is an RFC 6901 JSON Pointer, so the
    reader has to undo the escaping before showing it: two changes that name
    different values must not render identically.
  */
  it("renders a pointer without leaking its separators into the label", () => {
    expect(changeLogDiffPath({ op: "add", path: "/settings", after: 1 })).toBe("settings");
    expect(
      changeLogDiffPath({
        op: "replace",
        path: "/settings/private.auth.mode",
        before: 1,
        after: 2,
      }),
    ).toBe('settings["private.auth.mode"]');
    expect(changeLogDiffPath({ op: "add", path: "/items/0/name", after: "x" })).toBe(
      "items[0].name",
    );
  });

  it("quotes a token whose literal text would read as a nested path", () => {
    // `/a.b` is one key named `a.b`; `/a/b` is `a` → `b`. Before this package both
    // were stored as `a.b` and rendered the same.
    expect(changeLogDiffPath({ op: "add", path: "/a.b", after: 1 })).toBe('["a.b"]');
    expect(changeLogDiffPath({ op: "add", path: "/a/b", after: 1 })).toBe("a.b");
    // A slash or a tilde inside one token needs no quoting once the separator is
    // the dot: `a/b` cannot be read as `a` -> `b`.
    expect(changeLogDiffPath({ op: "add", path: "/a~1b", after: 1 })).toBe("a/b");
    expect(changeLogDiffPath({ op: "add", path: "/a~0b", after: 1 })).toBe("a~b");
  });

  it("keeps a legacy dot path readable exactly as it was written", () => {
    // Rows written before this package carry dot paths; their ambiguity is in the
    // data, and the renderer must not invent escaping that was never applied.
    expect(changeLogDiffPath({ op: "add", path: "a.b", after: 1 })).toBe("a.b");
  });
});
