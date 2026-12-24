# Operational CLIs — isolated one-shot operator image

Production API and worker images deliberately contain no operational CLI entrypoints or aliases. The only
CLI file retained in the normal runtime is `worker-health.js` for the Compose worker healthcheck; the
separately classified `src/seed-database.ts` bootstrap artifact remains available. Maintenance commands run in
the dedicated non-root Compose `operator` service (`--profile ops`) through `ops/run-cli.sh`. It builds the
`operator` Docker target, runs one command without starting the API/worker stack, then removes the container.
The persistent uploads directory must already have been initialized by the normal deployment (`storage-init`).
It is not part of a normal API/worker deploy and has no public port.

The operator image contains the 18 reviewed maintenance CLIs from the safety manifest. It does **not** contain
`ensure-e2e-actors`; that test-only command is built and executed on the GitHub E2E runner only after the public
API attests the pinned disposable target. Never use `docker exec` against the API/worker runtime for an
operational command.

## Preconditions

- Run from a checkout of this repository on the server/host that can reach the Compose Postgres, Redis, and
  internal services. `ops/run-cli.sh` changes to the repository root before invoking Compose.
- The root `.env`/Coolify Compose environment must contain the same `DATABASE_URL`, `DEPLOYMENT_ENV`, Redis
  settings, and TLS CA mounts used by the deployment. `OPS_TARGET_ENVIRONMENT` must exactly match the actual
  `DEPLOYMENT_ENV`; the CLI rejects a mismatch before opening its database client.
- Name the target on every invocation. Allowed values are `development`, `staging`, and `production`.
  `NODE_ENV` for this one-shot process is set to that value. A production write remains separately guarded by
  the command's explicit `--allow-production` policy, reason, active operator, and typed target confirmation.
- The operator process runs as the unprivileged `node` user, with a read-only root filesystem, dropped Linux
  capabilities, `no-new-privileges`, bounded `/tmp`, and only the normal persistent uploads/ledger mount.

## Read-only / plan examples

```sh
OPS_TARGET_ENVIRONMENT=staging ./ops/run-cli.sh change-log-integrity verify
OPS_TARGET_ENVIRONMENT=staging ./ops/run-cli.sh secrets status
OPS_TARGET_ENVIRONMENT=staging ./ops/run-cli.sh assets-seed-demo
OPS_TARGET_ENVIRONMENT=production ./ops/run-cli.sh replay-privileged-audit --limit 50
```

`replay-privileged-audit` defaults to a read-only preview. It selects only `audit.privileged` dead letters
whose `lastError` exactly matches one of the four reviewed metadata-schema errors; it never reads or prints
the outbox payload. Once the corrected schema is deployed and a preview is reviewed, a production replay is
an explicitly guarded write, in oldest-first batches of at most 100, and records the operator/reason through
the existing outbox replay metadata and the CLI operator audit. Replay one small batch, wait for the normal
worker drain to reduce pending to zero, and re-preview before continuing. Do not replay if preview shows any
other error category.

For database-backed commands, the wrapper owns exactly one `--environment` value. It keeps positional
subcommands first for `change-log-integrity`, `change-log-retention`, `config-package`,
`config-version-snapshots`, and `secrets`. Do not pass another `--environment` flag. The local artifact-only
`secrets pins` and `secrets webhook-secret` subcommands do not accept that CLI flag; the wrapper still requires
a declared `OPS_TARGET_ENVIRONMENT` for consistent invocation. For a read-only or dry-run command, do not
supply `--reason`, `--operator`, or `--confirm`; the shared parser rejects approval fields without `--apply`.

## Applying a reviewed change

First run the command without `--apply` and note the target fingerprint and expected confirmation phrase. Then
repeat the reviewed command with all required approval arguments. Example shape (use the actual change, actor,
reason, and phrase printed by the CLI):

```sh
OPS_TARGET_ENVIRONMENT=staging ./ops/run-cli.sh apply-settings \
  --apply \
  --reason "<specific operational reason>" \
  --operator admin@example.invalid \
  --confirm "apply-settings@staging:<12-hex-target-fingerprint>" \
  < settings.json
```

`apply-settings` and `assets-import --file -` read payloads from stdin; keep settings/password/file contents
out of argv, shell history, logs, CI annotations, and artifacts. The CLI performs its own strict argument
validation, production-policy check, target fingerprint, database/runtime budgets, and fail-closed operator
audit before writes. A successful command records the operator, reason, target fingerprint, bounded outcome,
and counts; secrets/input values are not copied to the audit payload.

For example, a sensitive reset remains a two-step operation:

```sh
OPS_TARGET_ENVIRONMENT=staging ./ops/run-cli.sh reset-mfa --email admin@example.invalid
OPS_TARGET_ENVIRONMENT=staging ./ops/run-cli.sh reset-mfa --email admin@example.invalid \
  --apply --reason "verified account recovery" --operator admin@example.invalid \
  --confirm "reset-mfa@staging:<12-hex-target-fingerprint>"
```

`--allow-production` is not a substitute for target confirmation. Use it only for commands whose manifest and
runbook explicitly allow a production write, after an approved maintenance window. `ensure-e2e-actors` has no
production override and cannot be run from the operator image.

## Command compatibility and artifacts

The wrapper accepts the manifest's ordinary operator command names: `apply-settings`, `assets-directory-sync`,
`assets-import`, `assets-seed-demo`, `change-log-integrity`, `change-log-retention`,
`classify-service-form-patterns`, `config-package`, `config-version-snapshots`, `install-rerun`,
`privacy-replay`, `replay-privileged-audit`, `rekey-asset-licenses`, `report-role-assignment-anomalies`, `reset-mfa`,
`seed-default-role-permissions`, `secrets`, and `settings-secret-inventory`.

For a command that creates a report/package file, choose an output path under `/usr/app/uploads` so the file
survives the one-shot container. Do not put secret-bearing output in a public artifact directory. The
`worker-health` probe stays in the worker runtime healthcheck and is not an operator command.

The bootstrap `db:seed`/`db:init` entrypoint (`src/seed-database.ts`) is separately classified and is not an
operational CLI; follow the bootstrap/deployment instructions rather than this wrapper.
