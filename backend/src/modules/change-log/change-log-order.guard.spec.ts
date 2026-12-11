import { readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";

/*
  W3.83 (`BA-clog-19`): an order that can tie is not an order.

  `W3.74` gave the read helper the tie-break `(createdAt desc, id desc)` and `W3.78`
  added `sequence` for the chain, so the *pagination* could no longer skip a row.
  The same rule was then copied — by hand — into six call sites: the chain head,
  the page query, the retention scan, the verifier dump, the checkpoint read and the
  CLI. Copies drift, and one already had: `purgeSealedChangeLogs` asked for "the
  latest checkpoint" by `createdAt` **alone**, while the CLI asked with the
  tie-break, so two processes could name two different "latest" checkpoints — and a
  purge is legal only for rows a checkpoint covers.

  This guard reads the sources, because the rule is about what the code *says*:
  every change-log order is taken from `change-log-order.ts`, and every order there
  that starts with a non-unique column ends with `id`.
*/

const changeLogDirectory = join(__dirname);
const helperFile = "change-log-order.ts";

function moduleSources(): { readonly file: string; readonly source: string }[] {
  const files = readdirSync(changeLogDirectory)
    .filter(
      (name) =>
        name.endsWith(".ts") &&
        !name.endsWith(".spec.ts") &&
        !name.endsWith(".d.ts"),
    )
    .sort();
  return files.map((name) => ({
    file: name,
    source: readFileSync(join(changeLogDirectory, name), "utf8"),
  }));
}

function cliSource(): { readonly file: string; readonly source: string } {
  return {
    file: "cli/change-log-integrity.ts",
    source: readFileSync(
      join(changeLogDirectory, "..", "..", "cli", "change-log-integrity.ts"),
      "utf8",
    ),
  };
}

/** Every `orderBy:` argument, from the keyword to the end of its value. */
export function readOrderByArguments(source: string): string[] {
  const argumentsFound: string[] = [];
  const keyword = /orderBy\s*:/g;
  let match = keyword.exec(source);
  while (match !== null) {
    const start = match.index + match[0].length;
    let depth = 0;
    let index = start;
    let opened = false;
    for (; index < source.length; index += 1) {
      const character = source[index];
      if (character === "{" || character === "[") {
        depth += 1;
        opened = true;
      } else if (character === "}" || character === "]") {
        depth -= 1;
        if (opened && depth === 0) {
          index += 1;
          break;
        }
      } else if (character === "," && !opened) {
        break;
      }
    }
    argumentsFound.push(source.slice(start, index).trim());
    match = keyword.exec(source);
  }
  return argumentsFound;
}

/** The helper states the rule as a returned array, so it is parsed the same way. */
export function readReturnedOrders(source: string): string[] {
  return [...source.matchAll(/return\s*(\[[\s\S]*?\]);/g)].map((match) =>
    match[1].trim(),
  );
}

const nonUniqueColumns = ["createdAt", "sequence", "chainPartition"];

describe("change-log ordering (W3.83)", () => {
  it("takes every change-log order from one place instead of inlining it", () => {
    const offenders: string[] = [];
    for (const entry of [...moduleSources(), cliSource()]) {
      if (entry.file === helperFile) {
        continue;
      }
      for (const orderBy of readOrderByArguments(entry.source)) {
        if (nonUniqueColumns.some((column) => orderBy.includes(column))) {
          offenders.push(
            `${entry.file}: orderBy ${orderBy.replaceAll(/\s+/g, " ")}`,
          );
        }
      }
    }

    expect(offenders).toEqual([]);
  });

  it("ends every case-insensitive order with the id tie-break", () => {
    const helper = moduleSources().find((entry) => entry.file === helperFile);
    expect(helper).toBeDefined();
    const orders = readReturnedOrders(helper?.source ?? "");
    const timeOrders = orders.filter((orderBy) =>
      nonUniqueColumns.some((column) => orderBy.includes(column)),
    );

    expect(timeOrders.length).toBeGreaterThanOrEqual(4);
    for (const orderBy of timeOrders) {
      expect(orderBy).toContain("id");
    }
  });

  it("is used by the call sites it was extracted for, so the guard cannot pass by seeing nothing", () => {
    const all = [...moduleSources(), cliSource()];
    const callSites = all.flatMap((entry) =>
      readOrderByArguments(entry.source).filter((orderBy) =>
        /(changeLog\w*Order|changeLogNewestFirst|changeLogOldestFirst|latestCheckpointOrder)\(/.test(
          orderBy,
        ),
      ),
    );

    expect(callSites.length).toBeGreaterThanOrEqual(8);
    const retention = all.find(
      (entry) => entry.file === "change-log-retention.ts",
    );
    expect(retention?.source).toContain("orderBy: latestCheckpointOrder()");
    const cli = all.find(
      (entry) => entry.file === "cli/change-log-integrity.ts",
    );
    expect(cli?.source).toContain("orderBy: latestCheckpointOrder()");
  });

  it("reads a single keyword argument as well as a list", () => {
    expect(readOrderByArguments('orderBy: { createdAt: "desc" },')).toEqual([
      '{ createdAt: "desc" }',
    ]);
    expect(
      readOrderByArguments(
        'orderBy: [{ createdAt: "desc" }, { id: "desc" }], take: 1',
      ),
    ).toEqual(['[{ createdAt: "desc" }, { id: "desc" }]']);
  });
});
