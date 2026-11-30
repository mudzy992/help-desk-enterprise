/*
  Which build is answering `/health`.

  Until 2026-12-01 the probe returned `{ status: "ok" }` and nothing else, so "the
  stack answers" and "the merged commit is live" were the same statement. They are
  not: a push to `master` starts a Coolify rebuild while the previous container is
  still serving, and a run started in that window describes code that is about to
  disappear. The post-merge browser gate (`docs/plans/CI-KVALITETNA-KAPIJA.md` §16)
  needs the difference, so the probe names the build — without touching its liveness
  contract: no database, no Redis, no network.

  Two independent answers, because the host may provide only one:

  * `commit` — `SOURCE_COMMIT` (what Coolify sets) or `APP_VERSION`. A host that
    sets a semantic version instead of a SHA lands here too, and simply will not
    match a commit: the caller then uses the second answer.
  * `startedAt` — when this process started. It survives a host that sets nothing,
    and it is enough to prove "this container was restarted after the merge".
*/

export type DeployedRevision = {
  /** Commit (or version) the host says it built; `null` when it says nothing. */
  readonly commit: string | null;
  /** ISO timestamp of this process start. */
  readonly startedAt: string;
};

/** Measured once: `process.uptime()` is monotonic, so the value cannot drift. */
export const processStartedAt = new Date(
  Date.now() - Math.round(process.uptime() * 1000),
).toISOString();

/**
 * The revision answering this process. `SOURCE_COMMIT` wins over `APP_VERSION`
 * because it is the SHA a deploy gate compares against; an empty or blank value is
 * reported as `null` rather than `''`, so a caller can tell "unknown" from "set".
 */
export function readDeployedRevision(env: NodeJS.ProcessEnv = process.env): DeployedRevision {
  const raw = (env.SOURCE_COMMIT?.trim() || env.APP_VERSION?.trim() || '').trim();
  return {
    commit: raw === '' ? null : raw.slice(0, 64),
    startedAt: processStartedAt,
  };
}
