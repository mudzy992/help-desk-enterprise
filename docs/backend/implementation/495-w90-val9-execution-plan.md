# W9.0 — plan izvršenja Vala 9

**Svrha:** uspostaviti obavezujući owner/scope/dependency/evidence plan prije otvaranja bilo kojeg `W9.x` koda. Ovo je plan-paket, ne zatvara BA nalaze i ne odobrava migraciju ili promjenu produkcijskog stacka.

## Scope i owner

- Generisani izvor: `docs/backend/backend-findings-plan.json`; tačno **71 BA ID** u wave 9 i 4 audit jedinice.
- **1/71 već zatvoren:** `BA-docs-01` (P1), ranije zatvoren u W2.7. Historijski ID ostaje u W9 inventoryju; ne dodjeljuje mu se ponovni paket ni novi broj.
- **70 otvorenih**: **13 P1 / 39 P2 / 18 P3**. Novi paketni niz zato ima `W9.1`–`W9.70`, bez rupe.
- **Accountable owner za W9.0 i ukupni wave:** WS-G — Runtime platform / Platform-SRE. To je postojeći owner u planu; W9.0 ne izmišlja personal assignee niti mijenja generisani `owner` field.
- **Support owneri po invarijanti:** WS-B (Prisma/DB i schema/transaction capability); WS-D (worker, scheduler, queue, delivery i drain); WS-C (settings/config/audit/change-log integrity); WS-E (secrets, privacy, SSRF/egress i redaction); WS-H (backend QA + platform — test matrice, disposable integration harness i traceability). Modulski owner pregleda business/UI/API ugovor; WS-G ostaje accountable za cross-module runtime acceptance.

## Zavisnosti W1–W3 prije izvršavanja

W1–W3 scope se koristi kao postojeći substrat; W9 paketi ne smiju napraviti lokalni duplikat primitiva.

| Izvor | W9 koristi / ugovor koji mora ostati stabilan | W9 paketi koji ga troše |
|---|---|---|
| Val 1 — runtime/platform | `BA-xcut-11` timeout + pool instrumentation; `-12` readiness/schema/write/queue contract; `-15` Redis reconnect/offline/namespace; `-16` cross-instance realtime; `-19` global policy wiring; `-21` metric cardinality/trace propagation; `-22` global rate limit; `-27` shutdown lifecycle; `-28` durable request logs; `-32` shared seed Prisma client. Health i ops probeovi moraju koristiti ove canonical DB/Redis, metrics, lifecycle i wiring ugovore. | Health 01–14; Observability 01–18; Ops-health 01–24; Docs 02–15 gdje koriste ove granice. |
| Val 2 — identity/access | Canonical actor, permission/scope, session/revocation i step-up ugovori (naročito authn/authz/RBAC/users/security closeouti). Health endpoints ostaju anoniman, minimalan status-only signal; ops dashboard, acknowledge/silence/DLQ, support bundle i docs/search enforceaju isti canonical guard/scope i privilege elevation gdje osjetljivost zahtijeva. | Ops-health 07, 17, 21, 23, 24; Observability 03, 04, 07, 08; Docs 02, 08–10, 15. |
| Val 3 — integrity/privacy/config | Durable audit/change-log i redaction ugovori; revision-fenced settings/config snapshot; secret handling; privacy retention/export constraints. Sensitive support bundle, alert configuration/delivery, history purge, dashboard error projection i docs artifact ne smiju zaobići te primitive niti vraćati sirovi secret/PII. | Observability 03–11; Ops-health 07–10, 15–18, 22–24; Docs 05, 08–10, 15. |

**Entry check svakog W9.x:** prije testa provjeriti stvarno stanje zavisnog BA ID-a u generisanom planu i njegov izvorni audit. Ako je preduvjet otvoren, ne implementirati novi ad-hoc primitive: zabilježiti blokadu i sačekati njegovu zatvorenu/odobrenu granicu. Nema otvorenih migration/owner odluka odobrenih ovim W9.0; paketi koji zahtijevaju schema migration, managed key, retention/legal hold, external recipient, SIEM/SMTP/Teams endpoint ili target stack moraju prije tog paketa tražiti vlasničku odluku prema §11.

## Obavezni redoslijed i jedinstvene oznake

Moduli ostaju redom iz §7 execution plana: **39 health → 40 observability → 41 ops-health → 42 docs**. Unutar svakog modula su prvo svi P1, zatim P2 pa P3; unutar istog severityja BA ID raste. `BA-docs-01` je zatvoren i izostavljen iz nove numeracije.

| Paketi | Modul / prioritet | Tačni BA ID-evi |
|---|---|---|
| `W9.1` | 39 health — P1 | `BA-health-01` |
| `W9.2`–`W9.10` | 39 health — P2 | `BA-health-02`–`BA-health-10` |
| `W9.11`–`W9.14` | 39 health — P3 | `BA-health-11`–`BA-health-14` |
| `W9.15`–`W9.18` | 40 observability — P1 | `BA-obs-01`–`BA-obs-04` |
| `W9.19`–`W9.28` | 40 observability — P2 | `BA-obs-05`–`BA-obs-14` |
| `W9.29`–`W9.32` | 40 observability — P3 | `BA-obs-15`–`BA-obs-18` |
| `W9.33`–`W9.39` | 41 ops-health — P1 | `BA-ops-01`–`BA-ops-07` |
| `W9.40`–`W9.51` | 41 ops-health — P2 | `BA-ops-08`–`BA-ops-19` |
| `W9.52`–`W9.56` | 41 ops-health — P3 | `BA-ops-20`–`BA-ops-24` |
| `W9.57` | 42 docs — P1 | `BA-docs-02` (`BA-docs-01` is prior W2.7 closure) |
| `W9.58`–`W9.65` | 42 docs — P2 | `BA-docs-03`–`BA-docs-10` |
| `W9.66`–`W9.70` | 42 docs — P3 | `BA-docs-11`–`BA-docs-15` |

No package number is reserved, duplicated, or shifted. W9.0 itself is the plan package and has no BA ID; its work is this exact mapping and owner/dependency/evidence contract. The first code package is W9.1.

## Per-finding evidence contract

Evidence below is the minimum targeted proof to name in that finding’s implementation note; add real integration/contract testing when the code path touches the corresponding external system. Do not claim a test is executed until the CI artifact/log proves it. For all packages: red-before/green-after test; applicable DB/Redis/queue or filesystem integration; user-visible E2E when UI/API behavior changes; `nest build`, `eslint --max-warnings=0`, `wiring:check`, `audit:traceability`; PR/Perf CI IDs; no raw sensitive values in logs/metrics.

| BA IDs | Required proof focus |
|---|---|
| `BA-health-01` | Real DB + Redis cancellation/deadline test; repeated timed-out probes stop accumulating clients/commands; outage/recovery integration. |
| `BA-health-02` | Deterministic pending-probe-across-TTL test proving no overlapping underlying work and recovery after settle/cancel. |
| `BA-health-03` | Clock/future timestamp boundary tests prove corrupt/future worker heartbeat cannot be healthy. |
| `BA-health-04` | Shared configured stale threshold contract tested in endpoint and worker CLI; boundary matrix. |
| `BA-health-05` | Controller/bootstrap test proves worker signal remains available through setup and DB outage without leaking dependencies. |
| `BA-health-06` | Real PostgreSQL migration/schema sentinel and application capability test; old/missing schema fails readiness safely. |
| `BA-health-07` | Real Redis write/TTL/read/delete plus required queue/pub-sub capability integration; cleanup/namespace isolation. |
| `BA-health-08` | Startup-ready/draining lifecycle tests through Nest bootstrap and shutdown, including readiness transitions. |
| `BA-health-09` | HTTP resource/rate/edge policy contract, bounded-load test, and anonymous route guard/wiring assertion. |
| `BA-health-10` | Controller + disposable PostgreSQL/Redis cancellation/resource-leak and deployment-health contract suite. |
| `BA-health-11` | Controller response header assertions for every health route, including error responses. |
| `BA-health-12` | Monotonic-clock rollback and bounded replica jitter tests with deterministic clock/random source. |
| `BA-health-13` | Response projection tests hide exact heartbeat age and distinguish unavailable from absent/stale state without raw internals. |
| `BA-health-14` | Metric/log transition tests for bounded failure class, duration, cache, cancellation; cardinality and redaction checks. |
| `BA-obs-01` | Large support-bundle fixture proves bounded/streamed memory behavior and complete/consistent output. |
| `BA-obs-02` | Parallel requests prove admission, rate, byte, and wall-time caps; over-budget requests terminate without resource growth. |
| `BA-obs-03` | Secret/PII canary tests across log, request and audit export prove redaction before serialization. |
| `BA-obs-04` | Privileged export policy tests for MFA/re-auth, reason, approval, scope and expiry; user-visible admin E2E for changed flow. |
| `BA-obs-05` | Snapshot allowlist/secret-canary tests reject undeclared settings and business payload. |
| `BA-obs-06` | Audit export bounds and integrity summary tested against real records, date/scope filters, and limit boundaries. |
| `BA-obs-07` | Durable audit lifecycle tests for successful, failed, aborted and downloaded export attempts. |
| `BA-obs-08` | HTTP/API tests prove GET/prefetch cannot trigger sensitive expensive mutation; CSRF/auth boundary and E2E if UI changes. |
| `BA-obs-09` | Maximum retention/recent-window settings boundary and effective DB/request retention tests. |
| `BA-obs-10` | Two-connection PostgreSQL test proves export reads one consistent config revision under concurrent writer. |
| `BA-obs-11` | Artifact contract verifies per-part size/hash/signature/encryption and managed expiry/revocation; negative tamper tests. |
| `BA-obs-12` | Typed event-loop/WS metric scrape tests with stable labels, no log-only substitute, cardinality budget. |
| `BA-obs-13` | Worker integration proves monitor activation and WS reporter recovery after delayed event-loop tick. |
| `BA-obs-14` | Service/controller/load/concurrency/redaction/export-failure matrix; no compile-blocked suite remains. |
| `BA-obs-15` | Oversized/deep message rejection and deterministic buffer-age/retention tests. |
| `BA-obs-16` | Throwing logger and invalid option matrix prove callback isolation and strict validation. |
| `BA-obs-17` | Two-instance WebSocket integration distinguishes local count from cluster total/unavailable; metric semantics/cardinality. |
| `BA-obs-18` | Generated-Prisma offline build plus all formerly blocked observability suites compile and pass. |
| `BA-ops-01` | Real PG/Redis/BullMQ timeout cancellation test proves no stranded operation and bounded recovery. |
| `BA-ops-02` | Crash-after-claim/restart test proves initial alert is retried/delivered, never silently lost. |
| `BA-ops-03` | Per-channel state/retry integration proves one channel success cannot close another failed channel. |
| `BA-ops-04` | More-than-50 recipients integration proves complete bounded fan-out and explicit coverage. |
| `BA-ops-05` | Restart/two-instance test proves fallback alert dedupe and lifecycle are durable and singular. |
| `BA-ops-06` | SSRF suite covers DNS/IP allowlist, private/reserved ranges, redirects and rebinding; outbound calls stay blocked. |
| `BA-ops-07` | Audit failure injection proves silence/DLQ mutation is denied or rolled back before Redis change. |
| `BA-ops-08` | Durable silence tests across Redis outage, flush/restore and multiple runners. |
| `BA-ops-09` | Durable per-recipient/channel ledger, lease/retry and partial-delivery PostgreSQL integration. |
| `BA-ops-10` | First nonzero DLQ baseline and stale/torn snapshot tests prove alarm is not suppressed. |
| `BA-ops-11` | Redis failure/partial batch injection proves metrics are retained or explicitly counted as loss/degraded, not silently dropped. |
| `BA-ops-12` | Real prefixed Redis namespace test for WS heartbeat SCAN/MGET, with isolated cleanup. |
| `BA-ops-13` | Redis SCAN failure injection yields unknown/degraded state, never false zero/healthy. |
| `BA-ops-14` | Partial-probe matrix checks expected vs observed queue coverage and surfaced gaps. |
| `BA-ops-15` | DB constraint/schema and concurrent transition tests for enum, JSON size/schema, atomic alert+delivery state (migration approval first if needed). |
| `BA-ops-16` | Unknown signal contract emits collector-degraded alert; recovery clears it only on verified data. |
| `BA-ops-17` | Permission-scoped dashboard tests prove raw inbound `lastError`/mailbox details never serialize. |
| `BA-ops-18` | Retention/delete failure, audit, legal-hold/export checkpoint tests; owner retention decision precedes code. |
| `BA-ops-19` | Compile all 12 suites and run crash/failover/multi-replica/outage-drill matrix against disposable PG/Redis/BullMQ. |
| `BA-ops-20` | Metric unit/scrape tests verify p95/max and aborted HTTP-response semantics with cardinality bound. |
| `BA-ops-21` | Permission manifest/guard tests distinguish acknowledge capability from view; E2E for visible action. |
| `BA-ops-22` | Revision-fenced settings integration and invalid-value boundary tests; no silent fallback. |
| `BA-ops-23` | Recipient ownership/domain and truncation/coverage contract tests, including unauthorized recipient rejection. |
| `BA-ops-24` | Audit-failure and idempotent send tests prove audit precedes external send; transport mock confirms no duplicate side effect. |
| `BA-docs-02` | Manifest duplicate/schema uniqueness tests prove restricted metadata/body cannot be merged by duplicate slug. |
| `BA-docs-03` | Runtime parser negative matrix for roles, part, slug, file path and full page schema. |
| `BA-docs-04` | Missing BS/EN artifact fails atomically; startup and mirror state never reports partial-loaded success. |
| `BA-docs-05` | Artifact version/build SHA/per-file hash/signature/API revision tamper and stale-artifact tests. |
| `BA-docs-06` | Path traversal/root-selection tests reject invalid slug before filesystem access. |
| `BA-docs-07` | Large manifest/page/translation/total-byte fixtures prove bounded startup time and memory. |
| `BA-docs-08` | Authorization-before-search/excerpt tests prove restricted text cannot affect visible results, score or snippets. |
| `BA-docs-09` | Full corpus/rate-limit/search-index tests prove bounded indexed search and permission-aware filtering. |
| `BA-docs-10` | Browser/CSP/sanitizer contract tests for hostile Markdown and version skew; no executable content. |
| `BA-docs-11` | Locale-index tests prove BS/EN navigation, page lookup and search are consistent. |
| `BA-docs-12` | Missing/unloaded translation test proves `englishTitle` is not exposed as an unintended fallback. |
| `BA-docs-13` | Pagination/API test proves `total` is the full match count before slicing. |
| `BA-docs-14` | Strict DTO tests reject partial integers (`10junk`, decimals, overflow) and invalid paging values. |
| `BA-docs-15` | Unblock all four suites; scoped-role, manifest-security, load and browser E2E tests pass on correct stack. |

## Wave acceptance and release gate

1. Source audits + generated plan + register show the exact 71 IDs; `BA-docs-01` remains historically closed and is not reimplemented.
2. Every `W9.1`–`W9.70` is independently accepted; no multi-finding implementation package. All 70 open IDs reach closed status with their exact code/test/CI evidence.
3. Wave gate from §10: `39–42` **71/71**; alert/recovery runbook proof and multi-instance proof (or an explicitly documented technical boundary) pass. A skipped/not-run gate is not green acceptance.
4. At every package closeout run traceability and docs guards; at wave closeout run full Jest/backend CI, real PostgreSQL/Redis integration, E2E for changed user-visible paths, and the alert recovery/multi-instance drill. Report run IDs and any stack outage separately from product test results.
5. `W9.0` grants no blanket migration, retention, key-management or external endpoint approval. Required owner approvals from §11 are tracked before the specific package that needs them.

**State:** plan defined. W9.x implementation remains blocked until this W9.0 plan is merged and baseline/owner preconditions are checked against the then-current master and generated findings plan.
