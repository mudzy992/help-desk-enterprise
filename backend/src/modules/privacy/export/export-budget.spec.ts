import { ExportBudget, type ExportBudgetLimits } from "./export-budget";

/**
 * W3.51 (`BA-privacy-08`): the budget is the only thing standing between a
 * subject's full history and the worker's heap. These are its edges.
 */
const limits: ExportBudgetLimits = {
  maxRows: 3,
  maxBytes: 100,
  maxDurationMs: 60_000,
};

describe("ExportBudget", () => {
  it("admits rows until the row limit and records the category that hit it", () => {
    const budget = new ExportBudget(limits);

    expect(budget.admit("tickets", 10)).toBe(true);
    expect(budget.admit("tickets", 10)).toBe(true);
    expect(budget.admit("tickets", 10)).toBe(true);
    expect(budget.admit("tickets", 10)).toBe(false);

    expect(budget.exhausted).toBe(true);
    expect(budget.snapshot()).toMatchObject({
      rows: 3,
      bytes: 30,
      exhausted: true,
    });
    expect(budget.truncations()).toEqual([
      { category: "tickets", included: 3, reason: "row_budget" },
    ]);
    expect(budget.notBuilt()).toEqual([]);
  });

  it("stops on the byte limit even while rows remain", () => {
    const budget = new ExportBudget({ ...limits, maxRows: 1000 });

    expect(budget.admit("messages", 60)).toBe(true);
    expect(budget.admit("messages", 60)).toBe(false);
    expect(budget.truncations()).toEqual([
      { category: "messages", included: 1, reason: "byte_budget" },
    ]);
    expect(budget.snapshot().bytes).toBe(60);
  });

  it("reports a category it never started as not built, not as truncated", () => {
    const budget = new ExportBudget(limits);
    for (let index = 0; index < 3; index += 1) budget.admit("tickets", 1);

    // The builder asks before querying: nothing is read for the rest.
    expect(budget.exhausted).toBe(true);
    budget.skip("audit");
    budget.skip("sessions");
    budget.skip("audit");

    expect(budget.notBuilt()).toEqual([
      { category: "audit", reason: "row_budget" },
      { category: "sessions", reason: "row_budget" },
    ]);
    // A category that only ever saw refusals is "not built", never "truncated".
    expect(budget.admit("problems", 1)).toBe(false);
    // `tickets` was never cut: it stopped at a page boundary, so it may be complete.
    expect(budget.truncations()).toEqual([]);
    expect(budget.notBuilt().map((item) => item.category)).toContain(
      "problems",
    );
  });

  it("treats a category stopped mid-way as truncated, not as complete", () => {
    const budget = new ExportBudget(limits);
    budget.admit("tickets", 1);
    budget.admit("tickets", 1);
    expect(budget.admit("tickets", 1)).toBe(true);

    // The builder reached the end of a full page and the budget said "no more":
    // tickets has rows but the next page was never read.
    budget.skip("tickets");
    expect(budget.truncations()).toEqual([
      { category: "tickets", included: 3, reason: "row_budget" },
    ]);
    expect(budget.notBuilt()).toEqual([]);
  });

  it("turns elapsed time into a reason of its own", () => {
    let now = 0;
    const budget = new ExportBudget(
      { ...limits, maxRows: 1000, maxBytes: 1_000_000 },
      () => now,
    );
    expect(budget.admit("tickets", 1)).toBe(true);

    now = 60_001;
    expect(budget.expired()).toBe(true);
    expect(budget.admit("tickets", 1)).toBe(false);
    expect(budget.truncations()).toEqual([
      { category: "tickets", included: 1, reason: "time_budget" },
    ]);
  });

  it("keeps one reason for the whole build once a limit is reached", () => {
    let now = 0;
    const budget = new ExportBudget({ ...limits, maxRows: 1 }, () => now);
    budget.admit("tickets", 1);
    now = 120_000;
    // The row limit was reached first; a later category must not claim "time".
    expect(budget.admit("audit", 1)).toBe(false);
    expect(budget.notBuilt()).toEqual([
      { category: "audit", reason: "row_budget" },
    ]);
  });
});
