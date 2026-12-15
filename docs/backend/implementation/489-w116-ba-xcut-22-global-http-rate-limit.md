# W1.16 — `BA-xcut-22`: global distributed inbound HTTP rate limit

**Datum implementacije:** 2026-12-15
**Val:** 1, Faza 4 — ostatak Vala 1
**Nalaz:** `BA-xcut-22` (P2) — „Nema globalnog/distribuiranog inbound rate limit ugovora”
**Status paketa:** implementacija, PR CI i browser spec `47` prolaze; Perf smoke check i daljnja analiza ostaju otvoreni, pa nalaz se ne zatvara.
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

### GitHub acceptance — PR #211, head `13f8e72`

- Glavni PR CI run [49531504208](https://github.com/mudzy992/help-desk-enterprise/actions/runs/49531504208) je **success**: backend build/full Jest, PostgreSQL + Redis integration (**26m18s**), frontend build/test, container/supply-chain, Docs guard i `CI gate` su prošli.
- Browser job [152500116191](https://github.com/mudzy992/help-desk-enterprise/actions/runs/49531504208/job/152500116191) je pokrenuo mapirani spec `47`: **2 passed / 0 failed / 0 flaky / 0 skipped**. Selector na punom PR diff-u je `specs=47`, `fallback=false`.
- Odvojeni Perf smoke run [49531504184](https://github.com/mudzy992/help-desk-enterprise/actions/runs/49531504184) je **failed**: 10/12 k6 pragova prošlo; `http_req_failed` i `service_catalog_contract_failures` pali su, a query-budget korak izmjerio je **4.974** upita/zahtjev preko 5.717 zahtjeva naspram praga 3.24. Runov API-log sažetak ne prikazuje non-2xx odgovore; uzrok još nije potvrđen. `gh run download` i job-log preuzimanje završavaju sa `EOF`, pa detaljni k6/HTTP error kodovi nisu bili dostupni.
- Dijagnostička korekcija za sljedeći run: CI Perf profil sada zadržava Redis-backed limiter, ali koristi zaseban throwaway ključ i najveći podržani budžet **100.000/IP/60 s** — svih 210 k6 VU-ova dijele runnerov loopback IP, dok se limiterov default **3.000/IP/60 s** već provjerava direktnim W1.16 testovima. Ovo sprječava da puni petominutni agregatni load bude umjetno ograničen; **nije zaključak da je limiter uzrok prethodnog runa**. k6 sada bilježi `status`/`error_code` za neuspjele HTTP pozive i zasebne razloge svakog nevažećeg service-catalog envelopea. Novi CI rezultat je potreban da potvrdi uzrok i stabilan query-budget gate.

`BA-xcut-22` ostaje otvoren dok Perf smoke nije razriješen, PR #211 nije mergean i W1.16 acceptance nije potpun. Full E2E ostaje po planu odgođen do kraja vala.

## 4. Rollout i granice

Nema DB sheme ni migracije. Prije produkcijskog deploya generisati jednu vrijednost `GLOBAL_HTTP_RATE_LIMIT_KEY_SECRET` (komanda je u [rate-limits.md §7](../../ops/rate-limits.md#7-globalni-inbound-http-limit-w116-ba-xcut-22)), upisati je u secret store na sve API instance i worker env (runtime validator je zajednički), i postaviti `TRUST_PROXY` prema stvarnom broju pouzdanih hopova. Različit HMAC ključ po replici razdvaja hash field-e i gubi cluster-wide budžet.

Budžet koristi **fiksni**, ne klizni prozor; zato su mogući kratki burstovi oko granice prozora. Kad se Redis oporavi, lokalni brojači iz outage perioda se ne prenose u Redis; shared enforcement nastavlja sa stanjem koje Redis već ima.

Tokom Redis outage-a aplikacijski proces nastavlja primjenjivati lokalni limit, ali postojeća Redis readiness politika i dalje može vratiti 503 i load balancer može ukloniti instancu iz rotacije. Fallback ne obećava cluster-wide enforcement niti zamjenjuje vraćanje Redisa; incident koraci su u [`ops/runbook/redis-down.md`](../../../ops/runbook/redis-down.md). Break-glass privremeno slabi zaštitu i zahtijeva incident odobrenje.
