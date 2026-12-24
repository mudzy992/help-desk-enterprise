# W9.13 — BA-health-13: minimalni javni worker-health odgovor

**Paket:** W9.13 — `BA-health-13` (P3)<br>
**Datum implementacije:** 2026-10-29<br>
**Status:** zatvoreno nakon mergea PR #246 kao `db927a02f846dc0e3ac77355269f437a62aae815` i uspješnog post-merge master CI-ja `51675120748`; final-head PR CI/PG+Redis, E2E critical flows i Perf prošli su. Nema DB migracije ni potvrđenog produkcijskog deploymenta.<br>
**Nalaz:** anonimni `/health/worker` izlagao je tačnu starost heartbeata, a Redis outage je mapirao na isti `fail/null` odgovor kao missing, malformed ili stale heartbeat.<br>
**Prethodni paket:** W9.12 (`BA-health-12`) zatvoren je u [paketu 507](507-w912-ba-health-12-monotonic-clock-cache-jitter.md).<br>
**Sljedeći paket:** W9.14 — `BA-health-14` (P3), lokalne metrike/logovi health probeova.

## Promjena i javni ugovor

`GET /health/worker` više ne vraća `heartbeatAgeSeconds`, Redis vrijednost, timestamp, konfigurisan stale prag ni exception detalje. Javni odgovor ima zatvoreni, sanitizovani oblik:

- svjež heartbeat: HTTP **200** `{ "status": "ok" }`;
- nedostupan Redis: HTTP **503** `{ "status": "fail", "reason": "redis_unavailable" }`;
- ključ nije prisutan: HTTP **503** `{ "status": "fail", "reason": "heartbeat_missing" }`;
- heartbeat je prestar: HTTP **503** `{ "status": "fail", "reason": "heartbeat_stale" }`;
- timestamp je neispravan ili prelazi dopušteni future-skew: HTTP **503** `{ "status": "fail", "reason": "heartbeat_invalid" }`.

Tako Redis read/timeout/connection greška više ne glumi uspješan `MGET` bez heartbeat ključa. Razlog dolazi samo iz zatvorene enum liste; host, credentials, sirova Redis vrijednost, timestamp, tačna starost i exception poruka nikad se ne serijalizuju. Postojeći `Cache-Control: no-store`, 503 statusi, setup-gate exemption i petosekundni per-process probe cache ostaju nepromijenjeni.

`evaluateWorkerHeartbeat` i dalje zadržava `heartbeatAgeSeconds` kao interni rezultat za worker CLI i `ops-health`, uz eksplicitno `fresh` / `stale` / `missing` / `invalid` reason. HTTP kontroler mapira interni rezultat u odvojeni minimalni `WorkerHealthResponse`; promjena javnog odgovora zato ne mijenja operativne potrošače signala.

## Red/green regresijski dokaz

Testovi su prvo dodani protiv starog ugovora, prije runtime izmjene. Targeted red run je pao na **17 testova u 3 suitea**: stari kontroler i stvarni HTTP odgovor vraćali su `heartbeatAgeSeconds`, a Redis exception se vraćao kao `heartbeatAgeSeconds: null`, bez razlike od missing signala.

Nakon implementacije:

- `npm test -- --runInBand --coverage=false src/modules/health` — **8 suiteova / 67 testova passed**, **5 integration suiteova / 18 testova skipped** zbog nedostupnog lokalnog PostgreSQL/Redis okruženja;
- spojeni health + worker CLI + ops-health skup — **10 suiteova / 87 testova passed**, **5 integration suiteova / 18 testova skipped**;
- unit/controller testovi pin-uju stale, missing, invalid/future i Redis failure kategorije te tačan javni shape bez age/timestamp/error polja;
- Nest HTTP setup-gate testovi provjeravaju `{ status: 'ok' }`, Redis outage `503` sa `redis_unavailable`, `no-store` i odsustvo internog Redis hosta;
- postojeći real PostgreSQL/Redis HTTP acceptance spec sada očekuje minimalni worker response. Njegova tri integration testa lokalno su skipped; to nije real-service acceptance.

## Lokalna tehnička provjera i baseline

- `npm run build` — prošao (`nest build`; generisani Prisma klijent je kompletan).
- Targeted ESLint `--max-warnings=0` nad izmijenjenim backend TypeScript fajlovima — prošao.
- `npm run wiring:check` — prošao: **99 controllera / 642 rute**.
- `npm run audit:traceability` nakon closeouta — **700/700**, **495 zatvoreno / 205 otvoreno**; `audit:traceability:test` **24/24 passed**.
- Docs guard — **32 stranice / 8 prijevoda / 10 provjera**, docs guard tests **9/9 passed**.
- `git diff --check` — passed.
- Master baseline GitHub Actions run [`51660565878`](https://github.com/mudzy992/help-desk-enterprise/actions/runs/51660565878) za SHA `41b9d35d1c0d530b1fbdb9f0762c4a00f768a126` je **success**. Ovo potvrđuje čisto stanje prije W9.13, ne CI acceptance ove promjene.
- Lokalne PostgreSQL + Redis env varijable nisu postavljene; **5 integration suiteova / 18 testova** ostaje skipped lokalno i nije acceptance. Code head `d05e4185ca0a1e4ef83ca70f321ad6f0900a0973` prošao je PR CI [`51666849349`](https://github.com/mudzy992/help-desk-enterprise/actions/runs/51666849349), disposable PostgreSQL + Redis job `159709470471`, E2E `159712798113`, CI gate `159722428747` i Perf [`51666849291`](https://github.com/mudzy992/help-desk-enterprise/actions/runs/51666849291). Finalni PR head `194b338f9c0f7352bfcbc545a12f87a15a72a5cf` prošao je CI [`51671214836`](https://github.com/mudzy992/help-desk-enterprise/actions/runs/51671214836), uključujući PostgreSQL + Redis job `159724060353`, E2E critical flows `159727764102`, CI gate `159736400312`, te Perf/k6 [`51671214736`](https://github.com/mudzy992/help-desk-enterprise/actions/runs/51671214736). PR #246 je mergean kao [`db927a02f846dc0e3ac77355269f437a62aae815`](https://github.com/mudzy992/help-desk-enterprise/commit/db927a02f846dc0e3ac77355269f437a62aae815). Post-merge master CI [`51675120748`](https://github.com/mudzy992/help-desk-enterprise/actions/runs/51675120748) prošao je; E2E critical flows `159740999038` i CI gate `159746066944` su success. Post-merge PostgreSQL + Redis job `159736811795` bio je skipped po push-scope pravilima; finalni PR integration job je acceptance dokaz. E2E je čekao mergeani revision na testnom targetu; produkcijski deployment nije potvrđen.

## Završni scope i procesni trag

Retrospektivna provjera PR diff-a razriješila je raniju razliku: implementacijski commit `d05e418` mijenjao je 13 fajlova; konačni PR diff imao je 24 putanje. Dodatnih 11 putanja su dokumentacijski W9.2–W9.12 artefakti (`audits/README.md`, generisani findings plan i paketi 497, 498, 500, 501, 503–507), preneseni ranijim W9.12 closeout/redeploy commitovima `62ca9ed` i `84bf2b8`; nisu dodatni W9.13 runtime scope.

GitHub PR metapodaci su pokazali `reviews: []`, `reviewRequests: []` i prazan `reviewDecision`; branch-protection API nije bio dostupan (403), pa ovaj closeout ne tvrdi da je formalni review obavljen ili da review pravilo nije postojalo. GitHub je prihvatio merge nakon zelenih provjera i čiste mergeability.

`BA-health-13` je zatvoren nakon final-head PR CI/PG+Redis acceptancea, Perf-a, mergea i uspješnog post-merge master CI-ja. Post-merge PG+Redis je preskočen po push-scope pravilima, dok je E2E critical-flow run prošao; stvarni integration dokaz ostaje PR job `159724060353`. Nema potvrđenog produkcijskog deploymenta.

**Sljedeći paket:** W9.14 — `BA-health-14` (P3), lokalne metrike i logovi health probeova.
