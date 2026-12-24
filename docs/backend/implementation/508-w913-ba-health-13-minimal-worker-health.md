# W9.13 — BA-health-13: minimalni javni worker-health odgovor

**Paket:** W9.13 — `BA-health-13` (P3)<br>
**Datum implementacije:** 2026-10-29<br>
**Status:** runtime promjena i lokalna red/green provjera su završene; PR #246 CI acceptance, uključujući disposable PostgreSQL + Redis, prošao je. Merge i post-merge CI su pending; nalaz ostaje otvoren. Nema DB migracije.<br>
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
- `npm run audit:traceability` — **700/700**, **494 zatvoreno / 206 otvoreno**; `audit:traceability:test` **24/24 passed**. PR #246 CI je prošao; nalaz ostaje otvoren do merge/post-merge evidencije.
- Docs guard — **32 stranice / 8 prijevoda / 10 provjera**, docs guard tests **9/9 passed**.
- `git diff --check` — passed.
- Master baseline GitHub Actions run [`51660565878`](https://github.com/mudzy992/help-desk-enterprise/actions/runs/51660565878) za SHA `41b9d35d1c0d530b1fbdb9f0762c4a00f768a126` je **success**. Ovo potvrđuje čisto stanje prije W9.13, ne CI acceptance ove promjene.
- Lokalne PostgreSQL + Redis env varijable nisu postavljene; **5 integration suiteova / 18 testova** ostaje skipped lokalno i nije acceptance. PR #246 CI [`51666849349`](https://github.com/mudzy992/help-desk-enterprise/actions/runs/51666849349) prošao je, uključujući disposable PostgreSQL + Redis job `159709470471`, E2E critical flows `159712798113` i CI gate `159722428747`; Perf/k6 [`51666849291`](https://github.com/mudzy992/help-desk-enterprise/actions/runs/51666849291) također je prošao. Merge/post-merge CI još nisu izvršeni; nema deployment tvrdnje.

## Status i sljedeći korak

`BA-health-13` se ne označava zatvorenim samo na osnovu lokalnih mock/unit testova. Build, targeted ESLint, docs guard, findings traceability i wiring provjere su prošli; PR #246 CI/PG+Redis acceptance i Perf smoke su zeleni. Sljedeći korak je merge i post-merge CI. Nakon tih gateova zatvoriti nalaz i osvježiti ovaj closeout, audit/registar/JSON status, master/handoff i ledger.
