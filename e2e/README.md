# E2E critical flows (Playwright)

Hybrid UI + API suite for RAW acceptance flows. Unit Jest/Vitest stay untouched.

## Prerequisites

1. Postgres + Redis up (`docker-compose` or Coolify)
2. Backend migrated and running (`backend`: `npm run start:dev` + worker)
3. Frontend Vite (`frontend`: `npm run dev`)
4. Copy `e2e/.env.example` → `e2e/.env` and set accounts / `DATABASE_URL` for actor seeding

## Run

```bash
cd e2e
npm install
npx playwright install chromium
npm test
```

## Actors (decision A)

`global-setup` ensures install when needed, then provisions the local USER/AGENT **through the public API**
(`POST /users`, then `POST /users/:id/reset-password` + `POST /auth/change-password`), so the harness needs no
database access for accounts. `DATABASE_URL` is used **only** to clear the test super admin's MFA before a run
(`helpers/reset-super-admin-mfa.ts`); without it the harness relies on a stored secret or
`E2E_SUPERADMIN_TOTP_SECRET`.

## CI

Everything lives in `.github/workflows/ci.yml` (model and reasoning: `docs/plans/CI-KVALITETNA-KAPIJA.md`).
The e2e job (`E2E critical flows`) expects a **live stack** — it does not start Postgres/Redis in GitHub-hosted
runners (Coolify contract) — and runs in three modes:

| Event | Mode | Scope |
|---|---|---|
| `pull_request` (and the change touches code) | **smoke — the gate** | the files the change can be seen in (`scripts/e2e-spec-selection.mjs`: `rbac/**` → `01,38`, `tickets/**` → `01,02,15`, `users/**` → `38,41`, `security/**` → `37,47`, `reports/**` → `12,17,18,55`, `sla/**` → `07,42,50`, …), falling back to the six `01, 02, 03, 15, 22, 54` (+`63`) only for an unmapped path or a union wider than four files; `retries=0`, `--max-failures=1` |
| `schedule` (nightly, 01:00 UTC) | **full** | all 62 files, `retries=1` |
| `push` to `master` | **post-merge gate** | the specs the merged diff is mapped to (`scripts/e2e-spec-selection.mjs`), `retries=1`, every mapped spec runs; it starts only after `/health` reports the merged commit |
| `workflow_dispatch` | triage or full | `specs=10,18,22`, `retries: 0`, `max_failures: 8`, or nothing for all files |

**The map is complete by census, not by claim** (`W2.56a`, §17 of `docs/plans/CI-KVALITETNA-KAPIJA.md`): every
backend module with routes is either mapped to the specs that call its routes or listed in
`moduleRuleExemptions` with a reason, and `scripts/e2e-spec-selection.test.mjs` compares both lists against
`docs/backend/backend-wiring-manifest.json`. Before that, 30 of 41 modules fell back to the smoke set — for
`security` and `sla` a set that contains no spec touching the module at all.

**This job never builds the application.** The checkout provides `e2e/` (specs and helpers) from the branch,
but Playwright talks to `vars.E2E_API_URL` / `vars.E2E_BASE_URL` — the revision Coolify last deployed from
`master`. So a pull-request run measures **the environment**, not the diff: green means "the stack is healthy
and the deployed revision passes the smoke subset", red means "the stack (or `master`) is in trouble". The
first run that sees a merged change is the nightly full run; the diff itself is gated by
`Backend build + test`, `Backend PostgreSQL + Redis integration`, `Frontend build + test`, the container build
and `k6 smoke`, all of which run from the checkout. Details and consequences: `docs/plans/CI-KVALITETNA-KAPIJA.md` §15.

A manual dispatch also takes `skip_gates` (**on by default**): the backend and frontend jobs are skipped and
both E2E jobs start immediately, so a run against a known-good stack does not wait ~15 minutes for the code
checks. Both E2E conditions begin with `!cancelled()` — a job whose `needs` were *skipped* is skipped too, no
matter what its own `if` says, unless the condition carries a status function (the first `skip_gates` dispatch
skipped the wizard job along with the two gates). Set `skip_gates=false` when a dispatch should be gated by them — on PRs and the nightly run the gates
always apply. The skipped jobs show up as `skipped` in the `CI gate` summary, which still fails on a real
failure anywhere.

**`Backend PostgreSQL + Redis integration` (~20 min) is gated the same way (W2.23).** A `pull_request` runs it when
the diff touches code; a **push** never starts it, because the pull request for the same SHA runs it and the push
evidence stays build/test/container/frontend/docs; the nightly `schedule` always runs it; a dispatch takes
`backend_integration=auto|skip|force` (default `auto`, `skip` for triage, `force` for a docs-only diff). One package
therefore costs **one** integration run instead of one per push, while `CI gate` still fails on a real failure and
shows a skipped job as `skipped`, never as a pass.

A push to `master` runs e2e **after the merge is live** (§16 of `docs/plans/CI-KVALITETNA-KAPIJA.md`): the job
first waits until `GET /health` names the merged commit (`node ../scripts/wait-for-deployed-revision.mjs`, up to
`vars.E2E_DEPLOY_WAIT_SECONDS`, 420 s by default), so the browser never measures the container Coolify is
replacing. If the stack reports neither a commit nor a start time the job **fails** instead of guessing —
an old container answering 200 is not proof of a deploy (first real run, 2026-12-01). It then runs the specs the merge was **mapped** to — the same selector as the pull request — not the
full suite; the nightly run still covers everything on a quiet stack. A push to any other branch does not start
the browser job at all: the stack does not contain that branch, and a run would describe someone else's code.

A pull request that touches only documentation (`docs/**`, `.cursor/**`, `*.md`, `perf/results/**`) runs the
fast `Docs guard` job instead (~1 min) — the product jobs are reported as *skipped* in the `CI gate` summary.

The job first typechecks this project (`npx tsc --noEmit -p tsconfig.json`), then runs a **Preflight** step
(prints `set`/`empty` per name — never a value, resolves the API and database hosts, calls
`$E2E_API_URL/health` until it answers `200` **and** `{"status":"ok"}` for up to 120 s, and probes
`$E2E_BASE_URL/` so a dead SPA fails there instead of inside the first sign-in), then
`node scripts/run-e2e.mjs`, which spawns Playwright and watches the stack (see
[When the stack disappears mid-run](#when-the-stack-disappears-mid-run)).

> **A green E2E job now means the specs ran.** When the repository variable `E2E_API_URL` is empty the
> Preflight step fails with `::error title=E2E did not run`, instead of silently passing (the earlier `exit 0`
> skip made a green checkmark meaningless).
>
> **Skipped is not green.** The required check on a pull request is the single `CI gate` job; its summary table
> lists every job with its result, so a skipped e2e is visible as `skipped` and never mistaken for a pass.

### What the job needs: repository variables and secrets

| Name | Kind | Purpose |
|---|---|---|
| `E2E_API_URL` | variable | Base URL of the stack API (e.g. `https://api.desk.ba101.top`). **Empty → the job fails with `E2E did not run`.** Before setup writes, `/health/e2e-target` must attest the pinned disposable target. |
| `E2E_TARGET_ID` | variable | Stable ID for the disposable E2E deployment (for example `e2e-staging-20261029`). Must match the backend's `E2E_TARGET_ID` and the API attestation. |
| `E2E_TARGET_DATABASE_FINGERPRINT` | variable | 12-character lowercase/uppercase hex fingerprint of the backend database coordinates (`host:port/database`, never credentials). Must match the API attestation; required for every E2E run. |
| `E2E_BASE_URL` | variable | Frontend base URL (e.g. `https://desk.ba101.top`); defaults to `http://localhost:5173`. |
| `E2E_SUPERADMIN_EMAIL`, `E2E_SUPERADMIN_PASSWORD` | secret | Super admin that already exists on that stack; the harness only signs in (and clears MFA when `E2E_DATABASE_URL` is set). On a fresh stack `ensureInstall` also creates it, and the password must pass the account-security policy (see below). |
| `E2E_USER_EMAIL`, `E2E_USER_PASSWORD` | secret | Disposable USER account of that stack; created and set up by the harness. |
| `E2E_AGENT_EMAIL`, `E2E_AGENT_PASSWORD` | secret | Disposable AGENT account of that stack; created and set up by the harness. |
| `E2E_DATABASE_URL` | secret | Postgres of that stack (same database as the API), used only to clear the super admin's MFA. Before any DB access its database name and direct-target fingerprint (or explicitly configured SSH-tunnel identity) are checked against the attestation. **The host must resolve from a GitHub runner** — see *Database reachability* below. The workflow also accepts a secret named `DATABASE_URL` as a fallback. |
| `E2E_SUPERADMIN_TOTP_SECRET` | secret (optional) | Base32 TOTP secret of the test super admin. With it the run does not need database access at all (no MFA reset). |
| `MFA_ENCRYPTION_KEY` | secret (optional) | Same base64 value as on the API backend. The CI job passes it to Playwright so `global-setup` can repair the super admin `UserMfa` row when a TOTP secret is already known. |
| `E2E_FORCE_MFA_RESET` | variable (optional) | Set to `1` to delete super-admin MFA in the database on every run even when `E2E_SUPERADMIN_TOTP_SECRET` is set. |
| `E2E_ALLOW_EMAIL_SEND` | variable (optional) | Set to `1` to let the specs that send a **real** e-mail through the stack's SMTP do it (today: spec 18 „send test to me“). Off by default: the stack sends through Gmail, which has a daily limit, and an exhausted quota must never be confused with a code regression. With the flag off the leg is a **visible skip**, not a pass, and the JSON summary prints it. |
| `E2E_DISABLE_EMAIL_CHANNEL` | set by the workflow (`1` on `pull_request`, `0` otherwise) | Closes the stack's notification-e-mail channel through the settings API for the duration of the run and restores the previous value in teardown (`e2e/helpers/outbound-email-gate.ts`). Needed because the flag above only guards the explicit send in spec 18, while `01/02/03` create tickets and the stack mailed on its own — every smoke run and every rerun spent the provider quota. Nothing is mocked: in-app notifications, templates, delivery rows and the health panel keep working and report `email_channel_disabled`. The nightly run leaves the channel open, so real sending keeps its coverage there. A cancelled run cannot leave the channel closed: setup restores an interrupted journal first. What the gate decided is written to `test-results/outbound-email-gate.json` (shipped in the `playwright-report` artifact) and reported as the `Outbound e-mail gate` check-run annotation, so the run itself shows whether the channel was closed and restored. |
| `E2E_SSH_HOST`, `E2E_SSH_PORT`, `E2E_SSH_USER`, `E2E_SSH_PRIVATE_KEY`, `E2E_SSH_DB_PORT` | secrets (optional) | With all of them set, the runner opens an SSH tunnel `127.0.0.1:15432 → <host>:<db port>` before the specs, so Postgres never has to be public. Then `E2E_DATABASE_URL` must point at `127.0.0.1:15432`. |
| `E2E_ENSURE_ACTORS` | variable (optional) | Set to `true` to run the test-only actor CLI from the GitHub runner before browser specs. It is built from this checkout and runs only after `/health/e2e-target` pins the disposable stack; direct DB fingerprints or the successfully opened fixed SSH tunnel are validated. It never uses `docker exec` in the deployed API runtime. Off by default. |
| `E2E_INSTALL_TOKEN` | secret | Only if the stack's install wizard is still open; must match the backend `INSTALL_TOKEN`. |

Steps (repository admin):

1. GitHub → repository → **Settings → Secrets and variables → Actions**.
2. **Variables** tab → *New repository variable*: add `E2E_API_URL`, `E2E_BASE_URL`, `E2E_TARGET_ID`, and `E2E_TARGET_DATABASE_FINGERPRINT`. On the disposable backend set `DEPLOYMENT_ENV` to `development`, `staging` or `test`, `E2E_TARGET_DISPOSABLE=true`, `E2E_TARGET_ID` to the same ID, and `E2E_TARGET_DATABASE_FINGERPRINT` to the same fingerprint; production/unmarked APIs return 404.
3. **Secrets** tab → *New repository secret*: add the secrets from the table (use disposable
   `e2e.*@example.com` accounts for user/agent; the passwords must satisfy the local password policy —
   see *Test accounts* below).
4. Run the workflow on `master` (or *Run workflow*), open **Preflight** and check that it did not fail with
   `E2E did not run` or `E2E stack unreachable`. Failures upload `playwright-report/` as the job artifact.

> **Repository, not environment.** `E2E_API_URL` and `E2E_BASE_URL` must be **repository variables**
> (Settings → Secrets and variables → Actions → **Variables**). A variable created under
> *Settings → Environments* is visible only to a job that declares that environment, and this job does not,
> so `${{ vars.E2E_API_URL }}` would be an empty string and Preflight fails with `E2E did not run`.

The stack must be reachable from GitHub-hosted runners (public HTTPS or a tunnel on the runner). Specs that
depend on scheduled jobs (for example the 15-minute flush of article views) behave differently when the worker
is not running next to the API.

### Database reachability (why the job can fail with `getaddrinfo EAI_AGAIN`)

`global-setup` clears the test super admin's MFA through `E2E_DATABASE_URL`. That host is resolved **on the
GitHub runner**, which has no route into the stack's Docker network: an internal Coolify/Docker name (a bare
26-character service id such as `hgpchekxb6dutalsyctu42al`) fails with
`Error: getaddrinfo EAI_AGAIN <host>` before a single spec starts. Pick one:

| Option | What to do | Trade-off |
|---|---|---|
| **Public Postgres port** | In Coolify, publish the Postgres port and put it into `E2E_DATABASE_URL` (public host + port, same credentials). | The database is reachable from the internet; protect it with a strong password and, if possible, an allow-list. |
| **SSH tunnel** | Set `E2E_SSH_*` (see the table) and point `E2E_DATABASE_URL` at `127.0.0.1:15432`; the job opens the tunnel itself. | Nothing has to be public; the runner needs an SSH key that may only forward ports. |
| **No database** | Leave `E2E_DATABASE_URL` empty and set `E2E_SUPERADMIN_TOTP_SECRET` for the account. | No DB exposure, but MFA cannot be reset between runs — the secret must stay valid. |

When the database is configured but unreachable, the harness now prints this instead of the bare DNS error,
and **continues** only if `E2E_SUPERADMIN_TOTP_SECRET` is present (otherwise it stops with the same text):

```
[e2e] MFA reset skipped: the host "<host>" does not resolve from a GitHub-hosted runner.
  Set E2E_DATABASE_URL to a connection string that is reachable from GitHub runners: …
```

### Triage: reading a red run

Every run now writes `results.json` and prints a compact summary at the end, so the reason is in the log even
before the artifact is opened:

```
Playwright (results.json): 58 passed, 10 failed, 2 flaky, 0 skipped.

FAIL 20-privacy.spec.ts:41 — 20 privacy › a DSR travels the list and the timeline
     Error: expect(received).toMatch(expected)
       Expected pattern: /^\[HD-2026-000123\] /
       Received string:  "[HD-2026-000124] Nova poruka"

SKIPPED 1 test(s) — a skip is not a pass:
     18 scheduled reports › send test to me needs a configured e-mail channel
```

- The failure block is deliberately longer than one line: Playwright keeps `Expected`/`Received`, the axe rule
  list and the wrapped `cause` on the following lines, and those are usually the whole answer
  (`e2e/scripts/summarize-playwright-json.mjs`, `errorDetail`). Output is capped at 15 lines per failure.
- **A skip is printed too** (`collectSkipped`): a spec that skips itself on a stack without SMTP must not look
  like coverage. A skip still means the step was *not* verified.
- **Artifacts** (`playwright-report`, `test-results`, `results.json`) are uploaded on every run, also on failure;
  `test-results` holds the traces of failed attempts (`trace: 'on-first-retry'`).
- **Retry policy** (`ApiClient.send`): a `GET` is always repeated once (2 s apart), and **any method** is repeated
  when the connection never opened (`UND_ERR_CONNECT_TIMEOUT`, `ECONNREFUSED`, `ENOTFOUND`, `EAI_AGAIN`, …) — a
  request that never reached the API cannot have written anything. A reset after sending is never repeated for a
  write. Specs 23 and 24 were lost to a 10 s connect timeout on `POST /auth/login` in the 2026-10-05 run.
- **Gateway answers are retried too** (`ApiClient.send`): a `502`/`503`/`504` whose body is not our JSON (an HTML
  page, plain text, an empty body) came from the reverse proxy, so the application never saw the request and
  *any* method is safe to repeat. Three retries 2 s / 10 s / 20 s apart bridge a rolling restart; after ~32 s the
  client raises `STACK_UNAVAILABLE: …` instead of `HTTP_503: <!DOCTYPE html>`. Covered offline by
  `unit/api-client-gateway-retry.spec.ts` (the e2e job runs `npx playwright test -c unit/playwright.config.ts`
  before Preflight); `E2E_GATEWAY_RETRY_DELAYS_MS=10,10` shortens the budget in a unit test.
- A network-level failure is never a bare `TypeError: fetch failed` any more: `ApiClient` (`send`) raises
  `NETWORK <METHOD> <path> failed: … (cause: ECONNREFUSED …) — the API at <url> was not reachable from the
  runner.` An **idempotent `GET` is retried once** (2 s apart), because the e2e job runs against a live stack
  that can be redeploying at that moment; writes are never retried.
- **Triage mode** (Actions → CI → *Run workflow*): `max_failures=8` stops after eight failures and `retries=0`
  does not retry them. A red run then takes a few minutes instead of ~35; the defaults (`0` / `1`) keep the full,
  strict run.
- **Dialogs: click the button, not its position.** `ModalContent` renders the X close button *after* the footer
  (`frontend/src/components/ui/modal.tsx`), so `getByRole('button').last()` inside a dialog clicks **close**. Use
  `getByTestId('confirm-dialog-confirm')` (or `'confirm-dialog-cancel'`) — spec 14 failed on every run until it did.
- **Heavy specs own their budget.** A spec that does several axe scans, opens a second browser context or signs in
  more than twice calls `test.slow()` (3× the global 90 s) and logs `phase()` markers, so a timeout says *where* the
  time went — spec 23 timed out at the global limit and specs 20/23 set their own budget.
- **Narrow the run**: the `specs` input takes comma-separated spec numbers, e.g. `specs=10,18,22`, and runs only
  `e2e/tests/10-*.spec.ts`, `18-*` and `22-*` (global setup still runs, so accounts and the install are prepared).
  An unknown number fails the step with `Unknown spec` instead of quietly running everything. Use it to re-check a
  fix in ~2 minutes instead of a full pass — the summary prints the line ready to copy:
  `NEXT TRIAGE RUN: specs=15,22 (…)`.
- **A stack outage is reported, never blamed.** `scripts/report-stack-outage.mjs` reads `stack-watch.json` after
  the run, prints the timeline, adds a step summary and exits **0** unconditionally: a warning when the stack came
  back (the tests decided the job — failures marked `[stack]`/`[stack-suspect]` and flaky retries inside the
  window describe the outage), an error annotation when the watchdog stopped the run (that run is already red).
  Nightly run 44999494543 (2026-11-22) was red *only* because the previous inline shell expanded `$E2E_API_URL`
  under `set -u` while that variable lived in other steps' `env:` — `E2E_API_URL: unbound variable` — with
  Playwright green at 124 passed / 0 failed / 3 flaky / 1 skipped and a 17-minute flapping-API window in the
  report. The step is covered offline by `scripts/report-stack-outage.test.mjs`; it reads the API from
  `stack-watch.json` (`apiUrl`), never from the environment.
- **`details` from an array is `details.issues`.** The standard error body keeps a list payload
  (`ConfigVersioningError`, `NotificationPreferencesError`) under `details.issues` instead of dropping it
  (`backend/src/common/request-context/format-error-response.ts`). Before that fix a refused
  `POST /config-versions/:id/rollback` answered `CONFIG_VALIDATION_FAILED` with `details: {}`, i.e. a code and no
  reason. `ApiRequestError` also names the call (`…: <body> (from POST /config-versions/:id/rollback)`) so a
  flake says *which* request failed; `unit/api-client-error-context.spec.ts` covers both.
- **A skip is not a pass** — `38-users-groups-rbac` deliberately skips the destructive "last two SuperAdmins"
  race on a stack where the configured account is not the only active local SuperAdmin; the skip reason (counts)
  is in `results.json` and in the summary. Do not count it as coverage.
- **Classify before fixing.** Each failure belongs to one of three groups: **(A) environment** — an add-on, SMTP
  or a permission is missing on that stack, so the spec (or the stack) must be adjusted; **(B) spec assumption**
  — the screen/API changed on purpose and the spec still expects the old shape; **(C) product bug** — the spec is
  right and the code is wrong. The fix differs completely, so the first pass records the group, not the patch.
- **The organizational-unit scope is a query parameter, not a header.** `ReportsController` carries
  `@RequireOrganizationalUnitScope` for the whole controller (`backend/src/modules/reports/reports.controller.ts`), so
  *every* reports call — including the pack *list* — must carry the unit:
  `/reports/packs?organizationalUnitId=<id>`. Without it the guard answers `FORBIDDEN` and the failing call looks like
  a product bug. Specs 29/30 show the correct shape; spec 14 failed on exactly this (2026-10-05).
- **Never swallow a response with `.catch(() => null)` in an assertion.** Spec 23 wrapped the pack list that way, so
  the `FORBIDDEN` above turned into a *passed* assertion — silent loss of coverage. If a call cannot be made
  conditional, let it fail loudly and fix the request instead.
- Numbers in the file names (`20-privacy.spec.ts`) are the spec numbers; the `list` reporter prints them the same
  way, so a list like `10, 11, 12` maps straight onto files.
- **The tree is a navigation shape, not a DN source.** `GET /organizational-units/tree` is narrowed by
  permission: a caller the API does not resolve as `organizationalUnit.manage` receives the summary projection
  (`id`, `name`, `type`, `parentId`) with no `distinguishedName` (W2.36). Build a child DN from the **detail**
  route (`GET /organizational-units/:id`) through `helpers/distinguished-name.ts`, which escapes the value per
  RFC 4514 and refuses a parent that is not a DN. Nightly `46390067905`: spec 10 appended to `undefined`, so the
  API answered a bare `400 INVALID_DISTINGUISHED_NAME`.
- **A config snapshot dies when the catalog changes under it.** `409 CONFIG_CATALOG_STATE_CONFLICT`
  (`details.issues[0].code = CATALOG_ENTITY_SET_CHANGED`) on `POST /config-versions/:id/rollback` means another
  spec created a service inside this spec's window — the suite shares one stack and runs files in parallel. The
  API's own remedy is a fresh snapshot, so spec 09 retries on that code only (never on any other failure).

### When the stack disappears mid-run

Nightly run [44049572740](https://github.com/mudzy992/help-desk-enterprise/actions/runs/44049572740)
(2026-11-17) is the reference case: Preflight saw a healthy API at 08:46 UTC and the earlier spec files passed,
and then — from spec 42 on — the reverse proxy answered its own HTML page (`<title>Site not available</title>`,
HTTP 503) for **both** `E2E_API_URL` and `E2E_BASE_URL`. Thirteen specs died on `ApiRequestError: HTTP_503: <!DOCTYPE html>`, spec 43
got the install-status gate error instead of the login form, two more timed out, and the job ended 47 minutes
later with "18 failed" — which reads like 18 regressions. The stack did not come back before the run ended.

The watchdog measures the GitHub runner's network path to the API; it does not measure availability from a user's device. An HTTP proxy page is positive evidence that the proxy answered; a connection timeout means only that the runner got no response. Three mechanisms keep these cases from being reported as product failures:

| Mechanism | Where | Effect |
|---|---|---|
| **Watchdog** | `scripts/run-e2e.mjs` | probes `$E2E_API_URL/health` every 15 s from the GitHub runner; 4 consecutive failures (~45 s) stop Playwright and write `stack-watch.json` with duration, network error, DNS answers, HTTP status and proxy-page details |
| **Classification** | `scripts/summarize-playwright-json.mjs` | a failure whose message carries a proxy/an HTML body/an unreachable-API signature is tagged `[stack]`; a timeout that ran inside the recorded outage window is tagged `[stack-suspect]`; the *triage* line only lists product failures |
| **Probe timeline** | `stack-watch.json` + the `Report the stack probe timeline` step | the exact `firstAt`–`lastAt` interval, whether it recovered, and every probe — match it against the stack's deploy/restart history |

The probe describes only the network path from the GitHub runner. A runner timeout does not prove the same URL is unavailable from a user's browser or another network; compare its DNS answers and timing with the hosting logs. `stack-watch.json` is uploaded with the report on every run. `E2E_STACK_WATCHDOG=off` disables the watchdog
(a local run against a machine that is still booting); `E2E_STACK_WAIT_MS` (default `120000`) sets the global-setup
wait; `E2E_STACK_FAILURES_TO_ABORT` (default `4`) and `E2E_STACK_PROBE_INTERVAL_MS` (default `15000`) tune the trip.

Reading a red run with an outage in it:

```
E2E health-probe prekid — rezultat vrijedi za mrežni put s GitHub runnera; nije dokaz dostupnosti ili nedostupnosti iz korisničkih mreža.
  GET https://api.example/health probe failed from 2026-11-17T09:14:02.118Z to 2026-11-17T09:38:41.004Z (25 min); recovered before the job ended: no.
  Playwright was stopped by the stack watchdog (scripts/run-e2e.mjs) — the rest of the suite did not run.
  13 failure(s) carry the hosting layer's error page or an unreachable API.
  2 further failure(s) timed out inside that window and are probably the same outage: 42-catalog-sla-routing-ux.spec.ts:686, 49-docs-smoke.spec.ts:6.
  CI runner nije dobio valjan odgovor. To samo po sebi ne dokazuje da je endpoint nedostupan korisniku ili drugim mrežama; uporediti DNS adrese i historiju hostinga/pokretanja za taj interval prije zaključka o uzroku.
```

A failure that is **not** tagged is the one to fix. In that same run exactly one existed: spec 30 asserted the
problem number on the ticket page without opening the rail section that holds it — `DetailSection` starts
`problems`, `links` and `formData` collapsed (`frontend/src/lib/tickets/detail-sections.ts`), so the link resolved
to a `<a>` that was `hidden`. Use `openDetailSection(panel)` from `helpers/ticket-detail-sections.ts`.

### Provjera zdravstvene rute iz CI-ja — razlika u odnosu na korisnikov pregled

E2E watchdog ne čita stanje iz korisnikovog preglednika. GitHub runner samostalno poziva `${E2E_API_URL}/health` Node `fetch`-om svakih 15 sekundi; zahtjev ima rok 10 sekundi i smatra se uspješnim samo kad dobije uspješan HTTP odgovor i JSON `{ "status": "ok" }`. Četiri uzastopna neuspjeha zaustavljaju Playwright kako se mrežni prekid ne bi prikazao kao greška proizvoda. Zbog toga korisnik može istovremeno otvoriti `/health`, dok je mrežni put s runnera u kvaru.

Runovi `50595851236` i ponovljeni pokušaj dnevnog runa `50588051579` bilježe vremenska prekoračenja s GitHub runnera; prijavljeni periodi su bili približno 8, odnosno 24 minute. Preflight i ciljno odobrenje prošli su ranije u tim runovima, što znači da problem nije bio stalni neispravan URL, već kasniji prekid puta ili dostupnosti. CI zapisi sami ne dokazuju da li su uzrok DNS, IPv4/IPv6, pravila pristupa, posrednik ili aplikacijski resursi, i ne omogućavaju povezivanje s hosting deploy/restart evidencijom.

Watchdog sada za neuspješnu probu bilježi trajanje, vrstu greške, DNS adrese i dostupne podatke o pokušanim socket adresama. Sažetak razlikuje „runner nije dobio HTTP odgovor” od slučaja kad je posrednik zaista vratio HTTP stranicu; ne zaključuje da je URL nedostupan svim korisnicima. Ove izmjene poboljšavaju dijagnostiku, ali **ne popravljaju** nepoznati mrežni/hosting uzrok. W1.12 ostaje na čekanju dok se uzrok ne utvrdi i provjera iz runnera ne prođe.

## The install wizard (F6) — a project of its own

The two wizard specs are `tests/51-install-wizard-minimum.spec.ts` and `tests/52-install-wizard-standard.spec.ts`
— they continue the shared numbering (…, 50, 51, 52). Their helpers, their config
(`install-wizard/playwright.install.config.ts`) and their wait-for-stack global setup live in `e2e/install-wizard/`,
because they must not run with the shared suite: its `globalSetup` calls `ensureInstall`, which finishes the
installation these specs exist to prove. The shared config keeps them out with `testIgnore`, and the shared CI job
refuses `E2E_SPECS=51|52` with a pointer to `install_spec`.

`install-wizard/playwright.install.config.ts` runs them through the **UI**, on a stack whose wizard is still open:

```bash
cd e2e
E2E_INSTALL_TOKEN=<the deployment's INSTALL_TOKEN> \
  npx playwright test -c install-wizard/playwright.install.config.ts
```

Just one of them — pass a **file name** (the filter is a regular expression, so a glob-looking
`51-*.spec.ts` means „5, 1, any number of hyphens, any character, spec…“ and matches nothing; a run with it ends
in `Error: No tests found`):

```bash
npx playwright test -c install-wizard/playwright.install.config.ts tests/51-install-wizard-minimum.spec.ts
npx playwright test -c install-wizard/playwright.install.config.ts tests/52-install-wizard-standard.spec.ts
npx playwright test -c install-wizard/playwright.install.config.ts tests/53-install-wizard-full.spec.ts
```

- Button labels are copy, not a contract: `install-wizard-submit.ts` matches the step's submit by name and, when the
  name does not resolve, clicks the step form's own `button[type="submit"]` (15 s budget). `install-wizard-e2e-copy.spec.ts`
  in the frontend suite pins that the bs/en copy still matches those patterns.
- And the step's **body** is not there the moment its headline is: the shell renders the `h1` while the step
  still loads (`PanelSkeleton`), so an „is the button there?“ check right after `reachStep` answers „no“ on every fresh
  run. `install-wizard-forms.ts` waits for the form itself (or for the sentence the step shows when the records already
  exist) before typing, and `clickStepSubmit` requires the headline to change after the submit — a click that did
  nothing is reported with the page's own `role="alert"` text instead of as a headline mismatch in the *next* step.
- So are the fields: a `required` input a helper leaves empty does not throw — the browser blocks the submit. The
  structure step asks for three names that start empty on a fresh installation; the spec types the server's own
  defaults.
- **Motion must never move a control.** Playwright clicks only an element whose bounding box held still for two
  consecutive frames, so an ancestor that animates geometry (spin, drift, scale) turns every click inside it into a
  30 s timeout. The wizard's decoration therefore animates pseudo-elements and `pointer-events: none` layers only, and
  `scripts/check-install-aurora.mjs` (check B, run in CI's frontend job) fails the build when a `.iw-*` container
  gains an infinite geometric animation. The airlock is the case that mattered: its rotating ring used to sit on the
  element holding `#install-token`.
- **51 — Minimum:** token gate → package → SuperAdmin → identity → local sign-in → structure → readiness →
  ready screen, then sign-in at `/login` and a real routed ticket on the seeded service. SMTP and the team are
  deferred on purpose, which is also what the post-install checklist must then list.
- **52 — Standard:** the same flow plus a real SMTP test mail, one invited team member, the „IT service desk“
  blueprint and the IT policy pack. Without a mail catcher (or any SMTP) the SMTP test fails, the step is
  **deferred** instead and the run reports it as an annotation — a skipped check is never a green one.
- **53 — Full:** walks the Full package, deliberately defers every allowlisted settings section, finishes with
  green readiness, and verifies that the post-install checklist contains deferred `section.*` items. It also
  proves the Standard baseline (SMTP, team, blueprint and policy pack) remains present in Full.

Why it is separate: the shared `global-setup` calls `ensureInstall`, which finishes the installation through the
API. That is exactly what these specs prove through the UI, so reusing it would make them pass by construction.
The wizard project's own `globalSetup` only waits for `/health`.

**A clean stack is the precondition.** The specs skip themselves (with the reason) when
`GET /install/status` reports `isCompleted: true`; and *open is not the same as fresh*: `nextStep` has to be
`profile`, the wizard's first step. A stack whose answers are still stored (a reopen without
`--include-step-markers`) reports `nextStep: provisioning` — the readiness screen — and cannot be walked from the
package step, because the answered steps are stored rows. `install-wizard/install-wizard-precondition.ts`
therefore stops the spec with the recipe below instead of failing 20 s later on a heading mismatch, and the CI
Preflight rejects the same state before the browser starts. A database reset is the only fully clean option
(reopening keeps the existing users, and spec 51 asserts the post-install checklist names *exactly* the two
deferred steps).

The reset itself needs nothing but the repo — and note that Prisma 7 no longer seeds from `migrate reset`
(the `--skip-seed` / `--skip-generate` flags were removed with it), so this cannot trip over the seed:

```bash
cd backend && npx prisma migrate reset --force   # drops schema public, applies all migrations
# then restart the backend: it re-creates the starting SLA profiles and the priority matrix on boot
```

(`psql "$DATABASE_URL" -c 'drop schema public cascade; create schema public'` does the same where the
`postgresql-client` package is installed. The standalone seed also runs from the compiled output only —
`npm run build && npm run db:seed` — because Prisma 7's generated client is TypeScript whose imports carry
`.js` specifiers, which ts-node cannot resolve. The wizard does not need it: the backend seeds the starting
SLA profiles on boot and the wizard's own `seed` step creates everything else.)

To run them against a finished installation, reopen the wizard first (ops only):

```sh
# Preview: note the target fingerprint and printed confirmation phrase.
OPS_TARGET_ENVIRONMENT=staging ./ops/run-cli.sh install-rerun --include-step-markers
# Apply only after reviewing the preview; supply the active operator and exact phrase.
OPS_TARGET_ENVIRONMENT=staging ./ops/run-cli.sh install-rerun --include-step-markers \
  --apply --reason "E2E install wizard" --operator admin@example.invalid \
  --confirm "install-rerun@staging:<12-hex-target-fingerprint>"
```

`install-rerun` needs `INSTALL_ALLOW_RERUN=true` and returns the *markers* to their defaults, so the steps whose
state lives in real rows stay answered and the specs walk past them (that is what `reachStep` handles). Between
spec 51 and spec 52 the wizard has to be reopened the same way, because 51 finishes the installation. Runbook:
`ops/runbook/ponovno-pokretanje-instalacije.md`.

Every attempt that answers at least one step leaves that answer behind — choosing a package is enough — so the
next attempt against the same stack needs the reset again: the marker-clearing reopen cannot bring back the
rows a step already created.

**In CI** the wizard runs only when a human asks for it: dispatch the workflow with `install_spec=51`, `52`
or `53` after resetting the database (or reopening the wizard) and setting `E2E_INSTALL_TOKEN`. The normal e2e
job **steps aside** for that dispatch — its global setup would complete the installation the wizard job is about
to walk. Preflight requires `GET /install/status` to report an open wizard at `nextStep=profile`; a finished or
partially answered stack fails before Chromium starts. Specs 52 and 53 additionally require every SMTP value
below. Each spec finishes the installation, so reset or marker-clearing reopen is required before the next run.

Dispatch-only is the implemented model. Whether it remains an accepted operational runbook or becomes an
isolated clean-stack CI job is tracked as **IN24**; until that decision, this job is not an automatic PR gate.

#### Install wizard CI variables and secrets

The workflow resolves every `E2E_SMTP_*` value as `${{ vars.NAME || secrets.NAME }}`. Use repository-level
Actions values, not Environment-scoped values (the job has no `environment:`).

| Name | Store | Wizard use |
|---|---|---|
| `E2E_SMTP_HOST` | Repository Variable or Secret | SMTP host; Gmail: `smtp.gmail.com`. |
| `E2E_SMTP_PORT` | Repository Variable or Secret | Submission port; Gmail TLS: `587`. |
| `E2E_SMTP_USERNAME` | Repository Secret (Variable also accepted by CI) | SMTP account username. |
| `E2E_SMTP_PASSWORD` | Repository Secret | SMTP password; for Gmail use an app password, never the account password. |
| `E2E_SMTP_FROM` | Repository Secret (Variable also accepted by CI) | Sender address accepted by the SMTP account. |

Empty GitHub values arrive as `""`, bypass local nullish defaults and leave **Dalje** disabled. Preflight therefore
fails 52/53 immediately when any SMTP value is empty; spec 51 does not require SMTP. For Gmail use
`smtp.gmail.com:587`, TLS, the full account address as username and an app password.

## State the suite owns and must reset

A run is executed against a **live** stack that people also use, so tests must not inherit what an earlier run (or a
person clicking around) left behind. Two rules, both learned from real failures on 2026-10-05:

- **Running timers are cleared by `globalSetup`** (`clearStaleTimers`, `helpers/time-tracking.ts` → `stopRunningTimer`,
  `GET /me/active-timer` + `POST …/stop`). Only one timer may run per agent, so a timer left by a failed run makes the
  *next* run's first `time-start` open the switch dialog and the header keep the old ticket number — a failure that
  looks like broken time tracking but is stale state. Spec 14 also clears its own timer, so a retry cannot inherit
  the timer its own failed attempt left.
- **A spec that depends on a setting pins it** for the duration of the test and restores it (`withSettings`,
  `helpers/assets.ts`), instead of assuming how the installation is configured. Spec 10 does this for
  `private.ticket.autoAssign.enabled` (a forward deliberately applies the target group's auto-assign strategy) and
  `private.ticket.groupInbox.enabled` (the flow needs an unassigned ticket in the group inbox).

### 5.4.0 security specs: 37 (extended), 46, 47

Three things in the 5.4 package need more care than the average spec, because they touch a *factor*, a *policy* or
*every account at once*:

- **46 — passkeys run against a real authenticator** (`helpers/virtual-authenticator.ts`): Chromium's WebAuthn
  **virtual authenticator** is installed through CDP (`WebAuthn.addVirtualAuthenticator`, resident key + user
  verification + automatic presence) *before the first navigation*, so `navigator.credentials.create/get` really
  executes and the server verifies a real COSE key, origin, RP ID, challenge and counter. Nothing is stubbed on
  either side, and no other spec may assume a passkey exists: the credential lives in the browser context, so it
  dies with the test (the `userHandle`/`signCount` assertions in the spec are how it proves the ceremony really
  ran). The **row** in the database, unlike the key, outlives the test: both 46 tests therefore *start* by dropping
  whatever an earlier (failed) run left on the account (`helpers/passkeys.ts` — an account that refuses is reported,
  not guessed at) and drop their own credential again in a `finally`. CI run 38255960313 inherited a leftover row
  and failed twice because of it: two "Ukloni" rows where the spec asserts one, and a removal that answered `204`
  because the leftover still counted as a second factor. The second test temporarily turns TOTP off (the profile
  hides that button for a SUPER_ADMIN, the API allows it while a passkey remains) and re-enrols it in a `finally`
  block, because a half-finished run must never leave the harness's super admin without a second factor.
- **47 — the rate limits are restored, always.** Both specs snapshot `GET /security/rate-limits` first and put the
  original values back in a `finally`, with a reason, so a failure cannot leave the installation with a 10-failure
  per-IP block. The effect is proven on the per-IP bucket only (the account bucket adds a bounded delay and never
  locks): ten failed logins for ten **distinct unknown accounts** from the same runner IP, then the next attempt
  answers `429 TOO_MANY_LOGIN_ATTEMPTS` with `details.retryAfterSeconds` equal to the window the admin just set.
  `login-429` in `GET /security/metrics/last-hour` must rise with it — that is the signal the ops runbook in
  `docs/ops/rate-limits.md` watches. A successful password login does **not** clear the IP bucket; the spec waits
  for its fixed window to expire and proves the correct credential is accepted again. `ApiClient.login` can reuse
  a cached session cookie, so the post-block probe uses `{ newSession: true }` to guarantee a real `POST /auth/login`;
  otherwise it could falsely "prove" expiry without testing the password path. The spec passes only after that real
  login succeeds, and the selector retains all other mapped E2E coverage alongside spec 47. **The restore must never
  hide the cause:** if the body of a test already failed, a failing restore only logs (`[e2e] the restore … also
  failed`) instead of replacing the original error — CI run 38244860637 reported nothing but the `VALIDATION`
  thrown by its own `finally` and cost a triage cycle. The spec also asserts the `PUT` answer (status `200`) right
  after the identity dialog, so a refused save names the HTTP status instead of timing out on "success message not visible".
- **37 (extended) — the bulk password reset is global and is reverted.** `POST /security/bulk-password-reset`
  raises `mustChangePassword` for **every** local account the application manages (SuperAdmins are excluded) and
  revokes their sessions, without changing a single password. The spec flags every account, proves the forced
  change on the USER, and then restores USER **and** AGENT through the documented admin path
  (`restoreTestActorPassword`: admin reset → temporary password → forced change), because "change it to the
  password it already has" is refused as `PASSWORD_REUSED`. Accounts created by *earlier* specs (10, 18, 20, 22,
  33) are flagged as well — no later spec signs in with them, and the plan of the suite is that no spec reuses an
  actor another spec created. **Blast radius:** on a stack that people really use, this spec signs every local
  account out and forces a password change at their next sign-in (SuperAdmins and Microsoft accounts excepted).
  It belongs on the dedicated E2E stack — never run the full suite against an installation with real users.
  **Since W2.23** the action is also honest about its own outcome: the body carries `failedUsers` (block could not
  be committed — the account is still usable), `pendingUsers` (block committed, registry marker pending) and
  `status`, and a run that needs a repeat answers **202 `PARTIAL`** instead of `200`. The spec pins the flag as
  consistent with the counters; a healthy stack answers `200 COMPLETE`.
- **48 — the CAPTCHA check must be **off** for a run, and the spec never turns it on.** `private.security.captcha.provider`
  is a live setting every sign-in reads, and the suite signs in dozens of times from one IP address. CI run 38296071922
  (2026-10-12) showed both halves of the trap: the first version of spec 48 switched the check on for the length of one
  test, spec 47 — running in parallel — got `400 CAPTCHA_REQUIRED` at its sixth wrong password instead of `401` and
  failed, and the next attempt of spec 48 started with the check still on and could not sign in at all. The spec now
  asserts the state it needs (`provider = none`, with the way out in the message) and checks the browser half by
  staging only the two answers with `page.route` (as spec 37 does): the real providers answer with the `captcha`
  block replaced, and `POST /auth/login` answered with the 400 the server sends. The real Cloudflare round trip is the
  operator's live check with real keys — a CI runner cannot solve a Turnstile challenge.
- **TOTP budget.** A TOTP step is single-use and 30 s long: `.auth/mfa.json` remembers the last used step, so the
  third code inside one window means waiting for the clock. Specs that need several SuperAdmin confirmations
  therefore regenerate **recovery codes** once (`POST /auth/mfa/recovery-codes`) and use them for the sign-in and
  the identity dialog (`allowRecoveryCode`), and the heavy specs call `test.setTimeout(…)` instead of inheriting
  the global 90 s.

## Test accounts (important)

`global-setup` changes the configured accounts:

- it **overwrites the password** of `E2E_USER_EMAIL` and `E2E_AGENT_EMAIL` through the API (admin
  reset → temporary password → forced change), only when the configured password does not work;
- with `DATABASE_URL` set, it **deletes the MFA** of `E2E_SUPERADMIN_EMAIL`, so the next login
  re-enrols it. The TOTP secrets exist only in `.auth/mfa.json` — or, when the database is not reachable,
  in the `E2E_SUPERADMIN_TOTP_SECRET` secret.

Use the reserved domain **`example.com`** (RFC 2606) for all three, e.g. `e2e.user@example.com`. No
real mailbox exists and the e-mail policy does not deliver there, so no mail leaves the system and the
temporary password is returned to the harness instead of being e-mailed. Do not add `example.com` to
the allowed e-mail domains.

So these must be disposable test accounts. The harness refuses any address whose local part does not start
with `e2e.` (for example `e2e.superadmin@example.com`), unless that address is listed on purpose in
`E2E_ALLOW_REAL_ACCOUNTS` (comma-separated).

### Actors that do not exist yet

On an already installed environment the harness only *signs in*: `provisionTestActors` needs a super-admin
session to create USER and AGENT, so when `E2E_SUPERADMIN_EMAIL` is not an account of that stack, nothing can
be provisioned and the run dies in `global-setup` — which reads like a product failure and is not one. This is
the normal state of a stack whose install wizard was completed by hand: the founder account is the super admin,
and it is not the test one.

The normal harness path provisions USER and AGENT through the admin API after the global setup has verified
`/health/e2e-target`. On an installed stack whose founder account is a different super admin, either create the
E2E super admin once in the UI (*Korisnici → Novi*, role SUPER_ADMIN, local password =
`E2E_SUPERADMIN_PASSWORD`) or enable the test-only runner path below.

`E2E_ENSURE_ACTORS=true` is an explicit, optional GitHub Actions variable. When enabled, CI builds
`backend/src/cli/ensure-e2e-actors.ts` from the checked-out source and runs it on the **GitHub runner**, after the
API attestation and (when configured) SSH tunnel are verified. It requires a disposable target ID and database
fingerprint matching the API response, refuses `NODE_ENV=production` regardless of overrides, validates a direct
database fingerprint or the successful fixed-port tunnel plus attested database name, and sends actor JSON only
on stdin. It does **not** SSH to the host to run `docker exec`, and the executable is absent from the production
backend runtime image. If the target pin or database path cannot be verified, the step fails before creating a
client or reading actor passwords. Leave the variable off when the disposable target is not explicitly configured.

`provisionTestActors` (the ordinary API path every run uses) also converges the roles of USER and AGENT on exactly
`USER` / `AGENT`: an extra assignment left behind by another suite, or granted by hand on the test stack, is
removed through `DELETE /users/:id/roles/:id` and the run warns with the role keys it removed. This matters because
capabilities are computed from the account's roles — daily run 44699058066 (2026-11-20) failed
`30-problem-lifecycle` with `canManage: true` for the AGENT actor although the product is correct (`AGENT` keeps
`problem.read`/`problem.report`; `problem.manage` belongs to `PROBLEM_MANAGER` and `ADMIN`, migration
`20270216090000_problem_groups`). If spec 30 now reports that `problem.manage` comes from the **AGENT role
itself**, the role matrix of that stack drifted: re-seed it from a trusted test-only runner or reset the role in
*Administracija → Role*. Removing an account's extra role cannot repair a role that carries the wrong permissions.

Refused, on purpose: an address that is not disposable (`e2e.*` / `E2E_ALLOW_REAL_ACCOUNTS`), a
directory-managed account (`entraObjectId` / `directoryObjectGuid` — its password belongs to Entra/AD), an
anonymized account, and a password the offline policy rejects (`--allow-policy-violation` is an explicit
test-only override, and the deployment's own policy is stricter still: organisation words plus the Pwned Passwords
check). An enrolled second factor is *reported*, not removed — `--reset-mfa` is an explicit test-only switch.
These switches do not alter the target attestation or production refusal.
The founder account obeys the same policy as every other local password (paket 5.1, `M1 #1`): at least
`private.auth.password.minLength` characters (12 by default), not on the common-password list, without the
product/organisation words and without parts of its own e-mail address. A password that fails is refused with
`400 PASSWORD_POLICY_VIOLATIONS` together with the list of broken rules — the install wizard shows that list and
the current minimum, so check it there before re-running a failed `POST /install/super-admin`.

The harness sets the USER/AGENT passwords through `POST /auth/change-password`, so they must satisfy the local
password policy (`backend/src/modules/authentication/security/password-policy.ts`): at least 12 characters, not
on the common-password list, without the product/organisation words and **without any part of the account's own
e-mail address** (a local part is split on `.`, `_`, `-`; every part of 4+ characters must not appear). An
address-derived password such as `ChangeMeE2eUser1!` for `e2e.user@example.com` is refused with
`CONTAINS_EMAIL_NAME`, which fails global setup before the first spec.

**The deployment also checks the Pwned Passwords range API** (`private.security.hibp.enabled`, **default ON**
since 5.4.0-d): a candidate that appears in a breach corpus is refused with
`400 INVALID_PASSWORD { violations: ['PWNED_PASSWORD'] }`. A stack that can reach `api.pwnedpasswords.com`
therefore decides whether `E2E_USER_PASSWORD`/`E2E_AGENT_PASSWORD` may be written at all — the first full run on
2026-10-12 (029f0ea) died in global setup exactly that way. The trace pinned the offender: the two actors are
provisioned in sequence and the refusal came on the **second** call, so the **USER** password
(`e2e.user@example.com`, `E2E_USER_PASSWORD`) was in the corpus while the AGENT's
(`e2e.agent@example.com`, `E2E_AGENT_PASSWORD`) was written without complaint.

The harness handles it without masking it:

- `restoreTestActorPassword` tries the configured password first. If the deployment refuses the candidate itself
  (any `INVALID_PASSWORD` violation), it generates a 32-character password (one of every class, no `I`/`O`/`l`/
  `1`/`0`), sets that, and records it in `.auth/actor-passwords.json` (git-ignored). `readE2EEnvironment()` prefers
  the recorded value, so every later sign-in of that run uses the same password. The generated value still has to
  pass every rule of the deployment — it is only absent from every corpus.
- The run **warns** with the actor e-mail and the violation and tells the operator to rotate the secret, so a weak
  or stale `E2E_*_PASSWORD` never passes unnoticed. `E2E_ACTOR_PASSWORD_FALLBACK=off` turns that into a hard
  failure for whoever wants the run to stop instead.
- A refusal is never confused with a real problem: only `400 INVALID_PASSWORD` counts as "the deployment does not
  accept this password". A 5xx, a missing temporary password or a network error still fails the run.
- Any other refusal (too short after a policy change, a new organisation word, an address-derived value) takes the
  same path — the generated password is not a way around the policy, it is a value the policy has no reason to
  refuse.

Rotate the two secrets to fresh random values to keep the log quiet, and never reuse a production password here:
HIBP re-checks every candidate, and a value a human picked is far more likely to appear in a corpus than one this
helper generates. `scripts/rotate-e2e-actor-passwords.mjs` does that from the repository root — it generates one
policy-safe password per actor, stores it with `gh secret set` (value on stdin, never printed, never in argv),
removes the local `.auth/actor-passwords.json` so a local run picks the new secret up, and prints what to do next:

```bash
node scripts/rotate-e2e-actor-passwords.mjs --dry-run   # shows the names and lengths only
node scripts/rotate-e2e-actor-passwords.mjs             # writes E2E_USER_PASSWORD and E2E_AGENT_PASSWORD
```

The **database is not touched by that script** — it only changes what the harness is told to use. The next E2E run
re-sets the DB passwords itself through the admin path (the configured value cannot sign in yet, so
`restoreTestActorPassword` completes reset + forced change), which is why a rotation needs no manual step.

### Val 6 — korelisani integration queue test 57

Test `57-integration-queue-correlation.spec.ts` je opt-in i inače je **skipped**. Za njega GitHub Actions varijabla `E2E_VAL6_QUEUE` mora biti `1`, a `E2E_BASE_URL`, `E2E_API_URL` i `E2E_DATABASE_URL` moraju pokazivati na **isti izolovani potrošni testni stack**, nikad na produkciju. Potrebni su testni korisnik i administrator, aktivni worker i integration queue s uključenim EMAIL ili EDGE kanalom, ispravno podešene notifikacije i testni primaoci; pri EMAIL scenariju SMTP mora prihvatati isporuku. Test stvara tiket i poruku, a nakon testiranja treba resetovati ili očistiti testni stack. Ne interpretirati skipped kao dokaz. Globalni E2E setup također mijenja testne račune/MFA i zato se cijeli suite ne smije usmjeriti na produkciju.

### Val 6 — mailbox → ticket test 58

Test `58-inbound-mailbox-to-ticket.spec.ts` je opt-in i inače je **skipped**. Prije uključivanja provjeriti da `E2E_BASE_URL`, `E2E_API_URL`, `E2E_DATABASE_URL`, ulazni mailbox i SMTP svi pripadaju **istom izolovanom, potrošnom testnom okruženju**, nikad produkciji. U GitHub Actions Repository Variables postaviti `E2E_VAL6_INBOUND=1`. `E2E_VAL6_SMTP_HOST`, `E2E_VAL6_SMTP_PORT`, `E2E_VAL6_SMTP_SECURE` (`true` samo za implicit TLS) i `E2E_VAL6_INBOUND_ADDRESS` mogu biti Repository Secrets ili Variables; ako su oba postavljena, Secret ima prednost. Ako SMTP traži autentikaciju, vrijednosti `E2E_VAL6_SMTP_USERNAME` i `E2E_VAL6_SMTP_PASSWORD` postaviti kao GitHub Actions Secrets, ne u razgovor. Pošiljalac je testni `E2E_USER_EMAIL`; mora biti aktivan korisnik i SMTP/provider mora prihvatiti tu adresu i dostaviti poruku u testni mailbox. Inbound worker mora biti uključen, dozvoliti sender/domenu, imati ispravno konfigurisan trusted authserv-id i `createTickets` s valjanom uslugom. Test čeka do tri minute nakon slanja; konfiguracija/backoff mogu zahtijevati kraći poll interval u testnom stacku. Test kreira stvarnu poruku i tiket te ih ne briše; poslije resetovati testni stack i mailbox. Ako je test preskočen, nema E2E dokaza.

### Val 7 — search / command palette (spec 60)

`60-search-command-palette.spec.ts` je dio **punog** i svakog ciljanog runa (`-f specs="60"`), ali **nije** u PR smoke
podskupu (`01,02,03,15,22,54`) — traje ~30 s i pravi jedan tiket. Tri testa: (1) HTTP ugovor `GET /search` na živom
rubu — tiket iz ovog runa pronađen po naslovu, projekcija tačno `{id, ticketNumber, title}`, `failedGroups` prazan,
`types=ticket` sužava odgovor; (2) refusali koje DTO obećava — `400` za whitespace-only/jednoznakovni upit,
`types=ticket,ticket`, `types=audit`, `limit=26` i nepoznat parametar (`forbidNonWhitelisted`), `401` bez sesije;
(3) klik kroz paletu header triggerom do `/tickets/<id>`. Spec **ne troši** rate-limit budžet (30/60 s po akteru,
60/60 s po adresi, a svi specovi dijele adresu) — 429 pokriva `search-rate-limit*.spec.ts`. Tiket se pravi jednom u
`beforeAll`, pa je `describe` u `serial` modu.

### Val 6 — realtime notifikacija test 59

`59-notifications-realtime.spec.ts` je opt-in (`E2E_VAL6_REALTIME=1` kao GitHub Actions Variable). Potrebni su izolovan potrošni stack s dva testna računa (requester i admin), omogućene in-app notifikacije za odgovor na tiket i ispravan WebSocket. Test stvara tiket i odgovor; poslije resetovati testno okruženje. Test bez varijable je skipped, ne dokaz. Pozitivni browser scenarij ne zamjenjuje provjeru revokacije i recoveryja.

### Oporavak prekidača formi u testu 15

Test 15 privremeno isključuje `private.ticket.forms.enabled`. Prije promjene fixture bilježi stvarnu početnu boolean vrijednost u privremeni lokalni journal pojedinačnog runa; zaseban Playwright teardown s dodatnim vremenom pokušava vratiti i provjeriti vrijednost. Ako čišćenje ne uspije, journal ostaje za retry ili global teardown istog runa; retry ne prihvata privremeni `false` kao novu početnu vrijednost. Test radi samo sa jednim workerom i izolovanim stackom bez konkurentnih promjena postavki. Potpuni prekid runnera, nedostupan API ili izgubljen journal mogu onemogućiti vraćanje: provjeriti postavku i vratiti je ručno na prethodnu vrijednost. Ne smatrajte fallback zamjenom za izolaciju ni garancijom oporavka.

Offline provjera oporavka (ne spaja se na stack): `npx playwright test -c unit/playwright.config.ts` iz direktorija `e2e`.

Dugotrajni E2E runovi s SSH tunelom za bazu uključuju SSH keepalive. To smanjuje rizik prekida zbog neaktivnosti, ali ne obnavlja prekinut tunel i ne dokazuje zašto je određeni prekid nastao. Ako 57/58 jave `ECONNREFUSED 127.0.0.1:15432`, provjeriti stanje SSH tunela i dostupnost udaljene baze; `E2E_DATABASE_URL` (ili fallback `DATABASE_URL`) čita se iz GitHub Actions Secrets.
