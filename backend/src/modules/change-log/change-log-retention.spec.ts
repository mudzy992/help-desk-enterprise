import {
  changeLogErrorCodes,
  changeLogRetentionLimits,
} from "./change-log.constants";
import {
  assertChangeLogRetentionScope,
  countChangeLogsDueForRetention,
  dueChangeLogEntityTypes,
  listChangeLogsDueForRetention,
  purgeSealedChangeLogs,
  resolveChangeLogLegalHoldEntityIds,
  sealChangeLogsForRetention,
} from "./change-log-retention";
import { latestCheckpointOrder } from "./change-log-order";
import {
  buildSealedChangeLogDiff,
  sealedChangeLogReasons,
} from "./sealed-change-log-diff";

/*
  W3.76 (`BA-clog-12`): the change log gets a lifecycle of its own.

  Three rules decide whether this is retention or destruction: the *content* goes
  before the row, a purge needs a published checkpoint to account for what it
  removes, and a legal hold wins over both. These tests pin those rules, not the
  SQL text.
*/

const cutoff = new Date("2025-01-01T00:00:00.000Z");
const scope = { entityTypes: ["ticket"], cutoff, take: 50 };

function rejectionCode(run: () => unknown): string | null {
  try {
    run();
    return null;
  } catch (error) {
    return (error as { code?: string }).code ?? null;
  }
}

function retentionClient(
  rows: readonly {
    id: string;
    entityType: string;
    entityId: string;
    createdAt: Date;
  }[] = [],
  checkpoint: {
    readonly id: string;
    readonly partitionHeads: unknown;
  } | null = null,
  root = true,
  // What the database says it changed; defaults to "all of them".
  written?: number,
) {
  const calls = {
    findMany: [] as Record<string, unknown>[],
    count: [] as Record<string, unknown>[],
    updateMany: [] as {
      where: Record<string, unknown>;
      data: Record<string, unknown>;
    }[],
    deleteMany: [] as { where: Record<string, unknown> }[],
    maintenance: [] as string[],
    checkpointFindFirst: [] as Record<string, unknown>[],
    transactions: 0,
  };
  const client = {
    changeLog: {
      findMany: async (args: Record<string, unknown>) => {
        calls.findMany.push(args);
        return rows;
      },
      count: async (args: { where: Record<string, unknown> }) => {
        calls.count.push(args);
        return rows.length;
      },
      updateMany: async (args: {
        where: Record<string, unknown>;
        data: Record<string, unknown>;
      }) => {
        calls.updateMany.push(args);
        return { count: written ?? rows.length };
      },
      deleteMany: async (args: { where: Record<string, unknown> }) => {
        calls.deleteMany.push(args);
        return { count: written ?? rows.length };
      },
    },
    changeLogCheckpoint: {
      findFirst: async (args?: Record<string, unknown>) => {
        calls.checkpointFindFirst.push(args ?? {});
        return checkpoint;
      },
    },
    $executeRaw: async (
      strings: TemplateStringsArray,
      ...values: readonly unknown[]
    ) => {
      // The maintenance session sets the toggle and the reason; the reason is the
      // only value we need to see.
      calls.maintenance.push(
        String(values[values.length - 1] ?? strings.join("")),
      );
      return 1;
    },
    $transaction: async (callback: (client: unknown) => Promise<unknown>) => {
      calls.transactions += 1;
      return callback(client);
    },
    // `isRootChangeLogClient` recognises a root client by `$connect`; a double
    // without it models a client that is already inside somebody's transaction.
    ...(root ? { $connect: async () => {} } : {}),
  };
  return { client, calls };
}

function row(id: string, createdAt = new Date("2024-06-01T00:00:00.000Z")) {
  return { id, entityType: "ticket", entityId: `ticket-${id}`, createdAt };
}

describe("change log retention scope (W3.76)", () => {
  it("refuses a run that names no entity class", () => {
    expect(
      rejectionCode(() =>
        assertChangeLogRetentionScope({ ...scope, entityTypes: [] }),
      ),
    ).toBe(changeLogErrorCodes.retentionScopeRequired);
    expect(
      rejectionCode(() =>
        assertChangeLogRetentionScope({ ...scope, entityTypes: [" "] }),
      ),
    ).toBe(changeLogErrorCodes.retentionScopeRequired);
  });

  it("refuses a batch that is not a page", () => {
    for (const take of [
      0,
      -1,
      1.5,
      changeLogRetentionLimits.maximumBatch + 1,
    ]) {
      expect(
        rejectionCode(() => assertChangeLogRetentionScope({ ...scope, take })),
      ).toBe(changeLogErrorCodes.retentionTakeInvalid);
    }
    expect(
      rejectionCode(() => assertChangeLogRetentionScope(scope)),
    ).toBeNull();
  });

  it("refuses a cutoff that is not a date", () => {
    expect(
      rejectionCode(() =>
        assertChangeLogRetentionScope({
          ...scope,
          cutoff: new Date(Number.NaN),
        }),
      ),
    ).toBe(changeLogErrorCodes.retentionTakeInvalid);
  });

  it("selects the classes whose period has passed", () => {
    const now = new Date("2026-12-29T00:00:00.000Z");
    // ~730 days before `now`: ticket data is due, config versions (365) are due too,
    // routing rules (1095) are not.
    const aged = new Date(now.getTime() - 800 * 86_400_000);
    expect(dueChangeLogEntityTypes(aged, now)).toContain("ticket");
    expect(dueChangeLogEntityTypes(aged, now)).toContain("config_version");
    expect(dueChangeLogEntityTypes(aged, now)).not.toContain("routing_rule");
    // A fresh cutoff makes nothing due.
    expect(dueChangeLogEntityTypes(now, now)).toEqual([]);
  });
});

describe("change log retention scan (W3.76)", () => {
  it("asks for one bounded page, oldest first, in the named classes only", async () => {
    const { client, calls } = retentionClient([row("a")]);
    const rows = await listChangeLogsDueForRetention(client, scope);
    expect(rows).toHaveLength(1);
    expect(calls.findMany[0]).toMatchObject({
      where: { entityType: { in: ["ticket"] }, createdAt: { lt: cutoff } },
      orderBy: [{ createdAt: "asc" }, { id: "asc" }],
      take: 50,
    });
  });

  it("excludes every entity under a legal hold", async () => {
    const { client, calls } = retentionClient([]);
    await listChangeLogsDueForRetention(client, {
      ...scope,
      heldEntityIds: ["ticket-1"],
    });
    expect(calls.findMany[0]?.where).toMatchObject({
      entityId: { notIn: ["ticket-1"] },
    });
    // An empty hold list must not become `notIn: []`, which matches nothing.
    const second = retentionClient([]);
    await listChangeLogsDueForRetention(second.client, {
      ...scope,
      heldEntityIds: [],
    });
    expect(second.calls.findMany[0]?.where).not.toHaveProperty("entityId");
  });

  it("counts with the same filter it scans with, so a preview is not a guess", async () => {
    const { client, calls } = retentionClient([row("a"), row("b")]);
    expect(await countChangeLogsDueForRetention(client, scope)).toBe(2);
    await listChangeLogsDueForRetention(client, scope);
    expect(calls.count[0]?.where).toEqual(calls.findMany[0]?.where);
  });
});

describe("sealing change log content (W3.76)", () => {
  it("replaces the diff with the versioned sealed payload, inside a maintenance session", async () => {
    const { client, calls } = retentionClient([
      row("a"),
      row("b", new Date("2024-07-01T00:00:00.000Z")),
    ]);
    const result = await sealChangeLogsForRetention(
      client,
      scope,
      sealedChangeLogReasons.retention,
    );

    expect(result.sealed).toBe(2);
    expect(result.oldestAt?.toISOString()).toBe("2024-06-01T00:00:00.000Z");
    expect(result.newestAt?.toISOString()).toBe("2024-07-01T00:00:00.000Z");
    // A root client opens the session in a transaction, so `set_config(..., true)`
    // dies with it and cannot leak to the next request on the same connection.
    expect(calls.transactions).toBe(1);
    expect(calls.maintenance[0]).toContain("retention: change-log content");
    expect(calls.updateMany[0]?.where).toEqual({
      id: { in: ["a", "b"] },
      sealedAt: null,
    });
    expect(calls.updateMany[0]?.data.diff).toEqual(
      buildSealedChangeLogDiff(sealedChangeLogReasons.retention),
    );
    expect(calls.updateMany[0]?.data.sealedAt).toBeInstanceOf(Date);
  });

  it("does not open a nested transaction when it was handed one", async () => {
    const { client, calls } = retentionClient([row("a")], null, false);
    await sealChangeLogsForRetention(client, scope);
    expect(calls.transactions).toBe(0);
    expect(calls.maintenance).toHaveLength(1);
    expect(calls.updateMany).toHaveLength(1);
  });

  it("reports what the database sealed, not what it selected", async () => {
    // Another worker sealed one row between the scan and the update; the filter
    // `sealedAt: null` skips it, and the report must say 1, not 2.
    const { client } = retentionClient([row("a"), row("b")], null, true, 1);
    expect((await sealChangeLogsForRetention(client, scope)).sealed).toBe(1);
  });

  it("does nothing when no row is due, and opens no session for nothing", async () => {
    const { client, calls } = retentionClient([]);
    const result = await sealChangeLogsForRetention(client, scope);
    expect(result).toEqual({ sealed: 0, oldestAt: null, newestAt: null });
    expect(calls.updateMany).toHaveLength(0);
    expect(calls.maintenance).toHaveLength(0);
  });
});

describe("purging sealed change log rows (W3.76)", () => {
  const checkpoint = {
    id: "cp-1",
    partitionHeads: {
      ticket: {
        hash: "a".repeat(64),
        throughCreatedAt: "2024-12-01T00:00:00.000Z",
        throughId: "z",
      },
    },
  };

  it("scans only sealed rows, so purge never selects content it would keep", async () => {
    const { client, calls } = retentionClient([row("a")], checkpoint);
    await purgeSealedChangeLogs(client, scope);
    expect(calls.findMany[0]?.where).toMatchObject({ sealedAt: { not: null } });
  });

  it("refuses to delete without a published checkpoint", async () => {
    const { client } = retentionClient([row("a")], null);
    await expect(purgeSealedChangeLogs(client, scope)).rejects.toMatchObject({
      code: changeLogErrorCodes.purgeCheckpointRequired,
    });
  });

  /*
    W3.83 (`BA-clog-19`): "the latest checkpoint" is a tie-break question.

    Two checkpoints written in the same millisecond have no order by `createdAt`
    alone, and this query used to ask exactly that — while the CLI asked with
    `id`. A purge is legal only for rows a checkpoint covers, so the two had to
    stop disagreeing: the query now takes its order from `latestCheckpointOrder()`,
    the same function the CLI uses.
  */
  it("asks for the latest checkpoint in the order the CLI also uses", async () => {
    const { client, calls } = retentionClient([row("a")], checkpoint);

    await purgeSealedChangeLogs(client, scope);

    expect(calls.checkpointFindFirst).toHaveLength(1);
    expect(calls.checkpointFindFirst[0].orderBy).toEqual([
      { createdAt: "desc" },
      { id: "desc" },
    ]);
    expect(calls.checkpointFindFirst[0].orderBy).toEqual(
      latestCheckpointOrder(),
    );
  });

  it("refuses to delete a row the checkpoint does not cover", async () => {
    const { client, calls } = retentionClient(
      [row("after-checkpoint", new Date("2024-12-02T00:00:00.000Z"))],
      checkpoint,
    );
    await expect(purgeSealedChangeLogs(client, scope)).rejects.toMatchObject({
      code: changeLogErrorCodes.purgeCheckpointRequired,
    });
    expect(calls.deleteMany).toHaveLength(0);
  });

  it("deletes covered rows through the maintenance helper, sealed only", async () => {
    const { client, calls } = retentionClient([row("a")], checkpoint);
    const result = await purgeSealedChangeLogs(client, scope);

    expect(result).toEqual({ purged: 1, checkpointId: "cp-1" });
    expect(calls.transactions).toBe(1);
    expect(calls.maintenance[0]).toContain("checkpoint cp-1");
    expect(calls.deleteMany[0]?.where).toEqual({
      id: { in: ["a"] },
      sealedAt: { not: null },
    });
  });

  it("confirms the checkpoint the operator named when one is given", async () => {
    const { client } = retentionClient([row("a")], checkpoint);
    await expect(
      purgeSealedChangeLogs(client, { ...scope, checkpointId: "cp-1" }),
    ).resolves.toEqual({ purged: 1, checkpointId: "cp-1" });
  });
});

describe("legal holds for the change log (W3.76)", () => {
  it("merges held people and held tickets into one sorted exclusion list", async () => {
    const takes: Record<string, unknown>[] = [];
    const ids = await resolveChangeLogLegalHoldEntityIds({
      ticket: {
        findMany: async (args) => {
          takes.push(args);
          return [{ id: "ticket-2" }, { id: "ticket-1" }];
        },
      },
      user: {
        findMany: async (args) => {
          takes.push(args);
          return [{ id: "user-1" }, { id: "ticket-1" }];
        },
      },
    });
    expect(ids).toEqual(["ticket-1", "ticket-2", "user-1"]);
    expect(
      takes.every(
        (args) => args.where !== undefined && args.take !== undefined,
      ),
    ).toBe(true);
  });
});
