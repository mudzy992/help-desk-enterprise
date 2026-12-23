# W1.16 — `BA-xcut-22`: global distributed inbound HTTP rate limit

**Datum implementacije:** 2026-12-15
**Val:** 1, Faza 4 — ostatak Vala 1
**Nalaz:** `BA-xcut-22` (P2) — „Nema globalnog/distribuiranog inbound rate limit ugovora”
**Status paketa:** W1.16 je implementiran i PR [#211](https://github.com/mudzy992/help-desk-enterprise/pull/211) je merged na [`953b219`](https://github.com/mudzy992/help-desk-enterprise/commit/953b2191fe1c49b01de06dbbfc204e83dc220e23) (2026-12-15). Nezavisni post-review je evidentiran u §5; raniji Perf pad se više ne reprodukuje, ali njegov tačan uzrok nije dokaziv iz nedostupnih logova.
**DB migracije:** nema.

## 1. Acceptance i odluke

- Globalna granica za svaki API HTTP zahtjev, prije body parsera i Nest route/guard/service rada.
- Default **3.000 zahtjeva po IP-u u fiksnom prozoru od 60 sekundi**.
- IP je vrijednost koju Express odabere po svojoj `trust proxy` konfiguraciji; limiter ne parsira `X-Forwarded-For`.
- Zajednički Redis budžet kada je Redis zdrav; pseudonimizirani identiteti bez plaintext IP-a u Redis key/field-u ili limiter logovima.
- Pri Redis kvaru nastavlja se sa bounded procesno-lokalnim budžetom i eksplicitnim `degraded` signalom; budžeti se tada množe po API instanci. Samo kvar i lokalnog store-a vraća 503.
- Operater može eksplicitno isključiti limit kao break-glass, uz restart.

## 2. Implementacija

### Enforcement i IP identitet

`backend/src/main.ts` podešava Express `trust proxy` iz `TRUST_PROXY` prije middlewarea. `mountGlobalHttpRateLimitIngress()` montira limiter nakon request ID/CORS/jeftine HTTP telemetrije, ali prije parsera; CORS se koristi sa `preflightContinue: true`, pa i preflight troši budžet prije normalnog 204 odgovora. Nema health-route izuzetka. `GlobalHttpRateLimitMiddleware` koristi normalizovani `request.ip`, a socket adresu samo kao fallback; ne čita forwarding header direktno.

Nest 11 `NestApplication.init()` registruje automatske body parser-e nakon pre-init `application.use()` slojeva. Produkcijski JSON parser se eksplicitno registruje poslije ingress middlewarea uz postojeći 512 KiB limit; Nest-ov `urlencoded` parser se dodaje poslije, tokom init-a. `rawBody: true` ostaje uključen, a test stvarnog Nest/Express parsera potvrđuje da simulator webhook potpis i dalje provjerava originalne bajtove.

### Budžet, Redis keyspace i privatnost

`global-http-rate-limit.ts` koristi UTC-aligned fiksni prozor i atomarni Redis Lua skript. Redis key je `global-http:rate:ip:v1:<window-seconds>:<window-index>`; ioredis mu dodaje `REDIS_KEY_PREFIX`. IP se normalizuje i HMAC-SHA256 ključem namjenskim za limiter pretvara u hash field. Redis čuva najviše **25.000** identiteta po prozoru plus jedno overflow polje, koristi `HINCRBY`, saturira count na limit + 1 i postavlja TTL do kraja prozora + 2 s. Procesno-lokalni store ima najviše **10.000** identiteta i jedan konzervativni overflow brojač. Oba store-a ograničavaju cardinality; overflow ne loguje adresu.

U produkciji `GLOBAL_HTTP_RATE_LIMIT_KEY_SECRET` mora biti kanonski base64 za tačno 32 bajta; isti ključ mora biti podešen na svim API replikama. `ops/redis-acl.line` uključuje `~*servicedesk:*`, koji pokriva namespaced key `production:servicedesk:global-http:rate:ip:v1:...`; `REDIS_KEY_PREFIX` se ne uklanja. Compose prosljeđuje `TRUST_PROXY` i limiter env varijable.

### Outage i response ugovor

Redis greška/circuit-breaker prebacuje proces na local fallback i jednom po prelazu loguje `global_http_rate_limit_store=degraded fallback=process_local shared_budget=false`; nakon uspješnog probe-a loguje `...=recovered`. Log sadrži samo tip razloga, ne IP. Limiter i dalje odgovara 429 po procesu; efektivna gornja granica tokom outage-a zavisi od broja replika. Ako local store ne može obraditi zahtjev, middleware vraća 503 `GLOBAL_HTTP_RATE_LIMIT_UNAVAILABLE` uz `Retry-After: 30`. Break-glass je `GLOBAL_HTTP_RATE_LIMIT_ENABLED=false` uz restart; samo `false`, `0`, `off` i `no` ga gase.

Prekoračenje vraća 429 `GLOBAL_HTTP_RATE_LIMITED`, standardni error envelope sa `details.retryAfterSeconds`, `Retry-After`, `Cache-Control: no-store` i `X-Request-Id`. `Retry-After` je preostalo vrijeme do narednog fiksnog prozora.

`GlobalHttpPolicyModule` centralno posjeduje limiter konfiguraciju, servis i middleware; middleware je eksportovan za API bootstrap. Existing APP_GUARD / APP_INTERCEPTOR / APP_FILTER manifest ostaje nepromijenjen. `AppModule` uvozi policy, `WorkerModule` ne.

## 3. Direktni dokaz

- `resolve-http-cors-options.spec.ts`, `global-http-rate-limit.configuration.spec.ts`, `global-http-rate-limit.spec.ts`, `global-http-rate-limit.middleware.spec.ts`, `global-http-rate-limit.bootstrap.spec.ts`, `global-http-policy.module.spec.ts` i `validate-runtime-environment.spec.ts`: **7 suiteova / 51 testova prošlo**. Pokriveni su default i bounds, HMAC/IP privatnost, fixed-window 429, trusted-proxy `request.ip`, CORS preflight, parser-before-route redoslijed, raw-body potpis, Redis fallback/degraded/recovered, overflow, 503 i Nest wiring.
- `global-http-rate-limit.integration.spec.ts`: **1 real-Redis test prošao** na Redis 7.2.5 sa dva ioredis klijenta/limiter instance; tri od sedam paralelnih zahtjeva su dopuštena, ostali su 429, hash je dijeljen i istekao je po TTL-u.
- ACL provjera na istom real Redis-u: test korisnik je učitan iz `ops/redis-acl.line` (samo privremena lokalna lozinka); test je koristio `REDIS_KEY_PREFIX=production:servicedesk`. Stvarni key je bio `production:servicedesk:global-http:rate:ip:v1:60:29955515`, HMAC field je sadržao count `1`, a nijedan nije sadržao test IP. Prefiksirani pristup je prošao, dok je isti korisnik bez prefiksa dobio ACL zabranu (`NOPERM`). Nije korištena produkcijska tajna ni Redis instanca.
- `npm run build`: **prošao** (`nest build`).
- `npm run wiring:check`: **99 controllera / 641 ruta / 3 APP_* providera**, prošao. `npm run wiring:test`: **14/14**; test sada odbija duplog limiter owner-a i provjerava da je middleware izvezen.
- `npm run test:wiring`: **5 suiteova / 14 testova prošlo**.
- `npm run test:integration-harness`: **30/30**; novi real-Redis spec je registrovan za isolated CI runner.
- `node --test scripts/e2e-spec-selection.test.mjs`: **22/22**; cijeli W1.16 diff (global policy, `main.ts`, CORS, env/runtime validation, Redis ACL, Compose, Perf smoke konfiguracija i CI/wiring harnessevi) sada mapira na spec `47` bez fallbacka.
- Full `npm run lint`: exit 0, **13 postojećih warninga** u nepovezanim fajlovima. ESLint nad svim izmijenjenim backend TypeScript/`.mjs` fajlovima i root selector fajlovima sa `--max-warnings=0`: **0 warninga / 0 errora**.
- `npm run audit:traceability`: **700/700**, 476 zatvoreno / 224 otvoreno; `BA-xcut-22` ostaje otvoren do mergea.

### GitHub acceptance — PR #211, head `df3236a`

- Raniji PR CI run [49531504208](https://github.com/mudzy992/help-desk-enterprise/actions/runs/49531504208) na `13f8e72` je prošao backend build/full Jest, PostgreSQL + Redis integration, frontend build/test, container/supply-chain, Docs guard i `CI gate`. Browser job [152500116191](https://github.com/mudzy992/help-desk-enterprise/actions/runs/49531504208/job/152500116191) eksplicitno je izvršio spec `47`: **2 passed / 0 failed / 0 flaky / 0 skipped**.
- Na ažuriranom headu `df3236a`, PR CI run [49537721179](https://github.com/mudzy992/help-desk-enterprise/actions/runs/49537721179) je **success**: backend build/full Jest, PostgreSQL + Redis integration (**30m39s**), frontend build/test, container/supply-chain, Docs guard, mapirani E2E critical flows i `CI gate` su prošli. Browser check [152522231065](https://github.com/mudzy992/help-desk-enterprise/actions/runs/49537721179/job/152522231065) je passed; check annotations potvrđuju **2 passed / 0 failed / 0 flaky / 0 skipped**. Selector suite je **22/22**, a simulacija cijelog diff-a bira `specs=47`, `fallback=false`.
- Perf smoke [49537720943](https://github.com/mudzy992/help-desk-enterprise/actions/runs/49537720943) na istom headu je **success**: **12/12 k6 pragova prošlo**, uključujući `http_req_failed` i `service_catalog_contract_failures` (0 contract failures; 0 neočekivanih HTTP/network/catalog failure labela). Query-budget prosjek je **2.683** preko **50.952** application requests, ispod CI kapije **3.24** (cilj 2.0), p95/max **8/60**; `/services` je **7.989 upita/request** kroz 1.262 zahtjeva. API-log sažetak nema non-2xx odgovora.
- Raniji Perf run [49531504184](https://github.com/mudzy992/help-desk-enterprise/actions/runs/49531504184) ostaje neuspješan historijski: `http_req_failed`, dvije catalog contract failures i query avg **4.974 / 5.717**; njegov artifact/job-log preuzimanje vraća `EOF`, pa se uzrok starog pada ne može pouzdano pripisati. Novi run prolazi uz tagovane HTTP `status`/`error_code` i catalog-field dijagnostike te zaseban throwaway HMAC ključ i Redis-backed CI cap **100.000/IP/60 s**. Taj cap uklanja zajednički loopback limit kao testni confound, ali **nije dokaz da je limiter uzrok ranijeg pada**. Trenutno je Perf kapija zelena, a stari incident ostaje bez konačnog root-cause nalaza.

W1.16 acceptance dokazi na headu `df3236a` su zeleni; PR #211 je kasnije ažuriran i merged na `953b219`. Full E2E ostaje po planu odgođen do kraja vala.

## 4. Rollout i granice

Nema DB sheme ni migracije. Prije produkcijskog deploya generisati jednu vrijednost `GLOBAL_HTTP_RATE_LIMIT_KEY_SECRET` (komanda je u [rate-limits.md §7](../../ops/rate-limits.md#7-globalni-inbound-http-limit-w116-ba-xcut-22)), upisati je u secret store na sve API instance i worker env (runtime validator je zajednički), i postaviti `TRUST_PROXY` prema stvarnom broju pouzdanih hopova. Različit HMAC ključ po replici razdvaja hash field-e i gubi cluster-wide budžet.

Budžet koristi **fiksni**, ne klizni prozor; zato su mogući kratki burstovi oko granice prozora. Kad se Redis oporavi, lokalni brojači iz outage perioda se ne prenose u Redis; shared enforcement nastavlja sa stanjem koje Redis već ima.

Tokom Redis outage-a aplikacijski proces nastavlja primjenjivati lokalni limit, ali postojeća Redis readiness politika i dalje može vratiti 503 i load balancer može ukloniti instancu iz rotacije. Fallback ne obećava cluster-wide enforcement niti zamjenjuje vraćanje Redisa; incident koraci su u [`ops/runbook/redis-down.md`](../../../ops/runbook/redis-down.md). Break-glass privremeno slabi zaštitu i zahtijeva incident odobrenje.

## 5. Nezavisna post-review provjera

Pregledani su ingress redoslijed u `main.ts`, Express trusted-proxy/IP normalizacija, Redis Lua atomicity i TTL, HMAC pseudonimizacija, local fallback i cardinality cap, circuit-breaker ponašanje, response envelope, runtime secret validation, Redis ACL namespace, Compose wiring i CI/E2E/Perf selekcija.

| Zahtjev / rizik | Nalaz |
|---|---|
| Svaki zahtjev prolazi limiter prije skupog rada | `main.ts` montira limiter prije body parsinga i Nest dispatcha; `trust proxy` se postavlja prije njega. CORS preflight također troši budžet, bez health/webhook izuzetaka. Bootstrap spec pokriva parser ordering i potpisani raw-body webhook. |
| Proxy/IP identitet se ne može birati kroz header | Middleware koristi Express `request.ip` prema `TRUST_PROXY` i normalizira IPv4/IPv6; ne parsira sam `X-Forwarded-For`. Nevalidan IP pada na socket address, zatim `unknown`. |
| Redis budžet je shared, atomic i ograničen | Lua skripta atomarno inkrementira per-window hash, saturira count, postavlja expiry, i ograničava tracked fields uz shared overflow bucket. Redis field sadrži HMAC, ne IP; runtime validation zahtijeva zajednički 32-byte production secret. |
| Redis outage ne tvrdi cluster-wide enforcement | Circuit breaker prebacuje na bounded local map i loguje degraded/recovered bez IP-a; docs/runbook izričito navode da se local quota množi po replikama. Samo local store error vraća 503. |
| Client errors su sigurni i operabilni | 429/503 standardizovani su sa `Retry-After`, `Cache-Control: no-store`, request ID i bez IP-ja u odgovoru. Break-glass je eksplicitan i logovan. |
| Deployment i test coverage prate ugovor | Centralni policy modul je jedini vlasnik; API-only root wiring i Redis ACL prefix pokriveni su testovima. Real Redis multi-client + ACL dokaz postoji u W1.16 originalnom closeoutu; CI PR #211 PostgreSQL + Redis job i Perf smoke su prošli. |
| Ograničenja su transparentna | Fiksni prozor dozvoljava boundary burst; outage fallback nije globalan; različit HMAC secret po repliki razbija shared identity; nema migracije. Ovo su dokumentovane trade-offe, ne skrivena garancija. |

**Nezavisne lokalne provjere:** build ✓; ciljane unit/bootstrap/runtime-env suiteove **47 passed / 1 real-Redis integration skipped** (sandbox nema `REDIS_HOST`); wiring check **99 controllera / 642 rute / 3 globalna providera**, wiring test **14/14**; integration harness **30/30**; E2E selector **23/23**; traceability **700/700**; relevantni ESLint `--max-warnings=0`, docs guard i `git diff --check` prošli. Real-Redis ACL/integration prolaz se oslanja na zabilježeni lokalni dokaz iz originalnog W1.16 rada i zeleni CI job, ne na ovaj sandbox run.

**Zaključak:** nisam našao funkcionalni nedostatak u W1.16 implementaciji. Nema potrebe za kodnim fixom; closeout ažurira ranije zastarjele statuse (PR #211 je već merged) i bilježi nezavisnu provjeru. Dokumentacijski post-review je PR [#223](https://github.com/mudzy992/help-desk-enterprise/pull/223); njegov CI se prati zasebno od izvornog PR #211. `BA-xcut-22` se zatvara na finding nivou; ostali rate-limit/observability nalazi izvan ovog paketa ostaju otvoreni.

## 6. W9.9 — anonimni health ingress (BA-health-09)

W9.9 nadograđuje postojeći globalni limiter, ali ne mijenja W1.16 opšti API ugovor: sve health rute i dalje troše opšti budžet **3.000/IP/fiksnih 60 s**, a dodatno imaju zaseban **300/IP/fiksnih 60 s** health budžet sa hard capom 300. Health hash koristi namespace `global-http:rate:health-ip:v1`, do 10.000 HMAC identiteta + overflow field; local fallback je ograničen na 2.000 identiteta + overflow bucket po procesu. Redis outage zato ne obećava cluster-wide enforcement.

`/health` i `/health/*` ingress dozvoljava samo `GET`/`HEAD` i stvarni CORS preflight za `GET`/`HEAD`; druge metode dobijaju `405`, a request body `413` + `Connection: close` prije parsera/Nest dispatcha. `TRUST_PROXY` ostaje izvor trusted-chain semantike; limiter nikad ne čita `X-Forwarded-For` direktno. API Node server dobija fiksne header, timeout, keep-alive, per-socket request i connection capove; `server.timeout` ostaje nepromijenjen zbog dugotrajnih WebSocket veza.

Dodatni implementation, bounded-burst/resource, HTTP/route/wiring, Compose i CI dokazi za W9.9 evidentirani su u [paketu 504](504-w99-ba-health-09-anonymous-health-ingress-budget.md). Ovo ne tvrdi da je konkretna Coolify/Traefik/WAF/CDN politika promijenjena: deployment provider nije kodiran u ovom repozitoriju. Operator mora uskladiti edge burst/allowlist, trusted-hop chain i cache pravila; health-success `Cache-Control: no-store` ostaje zaseban `BA-health-11`.
