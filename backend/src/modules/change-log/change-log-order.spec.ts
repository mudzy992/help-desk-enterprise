import {
  changeLogChainOrder,
  changeLogNewestFirst,
  changeLogOldestFirst,
  changeLogSequenceOrder,
  latestCheckpointOrder,
} from "./change-log-order";

/*
  W3.83 (`BA-clog-19`): the orders are values, so the shapes are asserted instead of
  trusted. A total order is a promise: same input, same output, on every process and
  every plan. `createdAt` and `sequence` are not unique, so each of them must carry
  `id` as the last word.
*/

describe("change-log orders (W3.83)", () => {
  it("pages newest first with the id tie-break", () => {
    expect(changeLogNewestFirst()).toEqual([
      { createdAt: "desc" },
      { id: "desc" },
    ]);
  });

  it("scans retention oldest first with the same tie-break", () => {
    expect(changeLogOldestFirst()).toEqual([
      { createdAt: "asc" },
      { id: "asc" },
    ]);
  });

  it("reads the chain partition by partition, then in write order", () => {
    expect(changeLogChainOrder()).toEqual([
      { chainPartition: "asc" },
      { createdAt: "asc" },
      { id: "asc" },
    ]);
  });

  it("reads correlation by the total order, then time and id", () => {
    expect(changeLogSequenceOrder()).toEqual([
      { sequence: "asc" },
      { createdAt: "asc" },
      { id: "asc" },
    ]);
  });

  it('gives "the latest checkpoint" exactly one definition', () => {
    // A purge is legal only for rows the latest checkpoint covers; if this ever
    // stops matching the page order, the two questions have two answers again.
    expect(latestCheckpointOrder()).toEqual(changeLogNewestFirst());
  });

  it("hands out a fresh array each time, so a caller cannot mutate the shared rule", () => {
    const first = changeLogNewestFirst();
    first.pop();
    expect(changeLogNewestFirst()).toHaveLength(2);
  });
});
