# W9.9 — BA-health-09: zaštita anonimnog health ingressa

**Paket:** W9.9 — anonimni health ingress, rate limit i Node HTTP resource budget<br>
**Nalaz:** `BA-health-09` (P2) — zatvoreno u W9.9 nakon mergea PR-a #242 i zelenog PR CI acceptancea.<br>
**Kodni commit:** `c17c78d` (`feat(health): bound anonymous ingress and HTTP resources`); PR head `6c1bce2abf6b0fd5170baecd3a2db93eaf91c763`<br>
**Acceptance:** PR [#242](https://github.com/mudzy992/help-desk-enterprise/pull/242) spojen na `master` kao `fbd767a1c612e2fd010fc31ff2e262f87420710d`.<br>
**CI:** PR run [`51460517619`](https://github.com/mudzy992/help-desk-enterprise/actions/runs/51460517619) zelen (uključujući PostgreSQL + Redis integration); Perf/k6 [`51460517504`](https://github.com/mudzy992/help-desk-enterprise/actions/runs/51460517504) zelen; post-merge CI [`51467132871`](https://github.com/mudzy992/help-desk-enterprise/actions/runs/51467132871) zelen.<br>
**DB migracije:** nema

## Nalaz i acceptance

Anonimne health rute su prije W9.9 bile izvan globalnog rate limita, a API Node server nije imao eksplicitni ukupni connection cap ni paketno zaključane header/keep-alive/request vrijednosti. Probe cache je štitio dio DB/Redis rada, ali nije ograničavao ingress, parsiranje, event loop ni connection state.

Acceptance za `BA-health-09` traži da sva javna health ruta-family prolazi kroz limiter prije parsera i Nest guard/controller rada; da health ima zaseban, stroži i tvrdo ograničen quota uz postojeći opšti API quota; da Node server ima eksplicitne HTTP resursne granice; te da stvarni HTTP contract, overload ponašanje, anonimne rute i wiring imaju regresijske guardove. Ovaj paket ne mijenja controller payload/readiness semantiku i ne tvrdi da je Coolify/Traefik/WAF/CDN politika izvan repozitorija promijenjena.

## Implementacija

- `GlobalHttpRateLimiter` zadržava opšti podrazumijevani budžet **3.000/IP/fiksnih 60 s**. Health rute dodatno troše zaseban **300/IP/fiksnih 60 s** bucket; konfiguracija prihvata samo `1..300`, a nevažeća vrijednost se vraća na default 300. Health prozor ostaje fiksan i ne nasljeđuje opšti `windowSeconds`.
- Health Redis namespace je `global-http:rate:health-ip:v1`; HMAC identiteti ne sadrže raw IP. Redis prati najviše **10.000** health identiteta + overflow field, a process-local fallback najviše **2.000** + overflow bucket. Opšti limiti ostaju 25.000 Redis / 10.000 lokalno. Redis outage fallback je per API instanca, nije cluster-wide garancija.
- `/health` i `/health/*` prihvataju `GET`/`HEAD` i stvarni CORS preflight samo za `GET`/`HEAD`. Druge metode vraćaju `405` + `Allow`; request body na health endpointu vraća `413` + `Connection: close`. Klasifikacija putanje je case-insensitive kao Express default, tako da `/HEALTH` ne može zaobići health kvotu. Odbijanja nastaju poslije oba limita, ali prije bilo kojeg body parsera ili Nest guard/controller dispatcha. Zbog toga i nevažeći health poziv troši quota.
- IP identitet se uzima iz Express `request.ip` prema `TRUST_PROXY`; middleware nikad ne parsira `X-Forwarded-For`. `Cache-Control: no-store` važi za ingress error odgovore. Uspješni health payloadi još nisu eksplicitno no-store; to ostaje `BA-health-11`.
- Nest bootstrap sada eksplicitno koristi `bodyParser: false`, primjenjuje `applyApiHttpServerResourceBudget()` prije `listen()` i montira ingress limiter prije ručno montiranih JSON/urlencoded parsera. Wiring checker odbija vraćanje implicitnog Nest parsera ili izmjenu redoslijeda.
- Node HTTP budžet prije `listen()`: `maxHeaderSize=16 KiB`, `maxHeadersCount=100`, `headersTimeout=10 s`, `requestTimeout=180 s`, `keepAliveTimeout=5 s`, `maxRequestsPerSocket=1.000` i `maxConnections=4.096` po API procesu. `server.timeout` se namjerno ne mijenja zbog dugotrajnih WebSocket veza; connection limit uključuje i upgraded Socket.IO/WebSocket sockets.
- Compose prosljeđuje health quota kroz zajednički app-environment anchor koji koriste API i worker. Perf-smoke throwaway stack eksplicitno ostavlja health kvotu na 300. Runbook/dokumentacija objašnjavaju TRUST_PROXY, shared HMAC secret, outage fallback i potrebu da vanjski edge ne cacheira health odgovore niti postavi agresivniji limit od orchestrator/monitor polling budžeta.

## Direktni testni dokaz

- `src/common/global-http-policy/global-http-rate-limit.configuration.spec.ts` — defaulti, granice i pokušaji podizanja health kvote iznad 300.
- `src/common/global-http-policy/global-http-rate-limit.spec.ts` — odvojeni fixed-window namespace, odvojeni quota, health Redis identity cap, counter saturation, overflow i bounded local fallback.
- `src/common/global-http-policy/global-http-rate-limit.middleware.spec.ts` — stvarni Express HTTP zahtjevi za health route granicu, `GET`/`HEAD`/CORS preflight, `405`, `413` + close, parsiranje, general/health quota interakciju, `429` envelope i trusted-proxy IP izbor. Deterministični **350-request burst** sa istog source IP-a izvršava tačno **300 health handler poziva**; preostalih 50 odgovora su `429`.
- `src/modules/health/health.setup-gate.spec.ts` — prava Nest HTTP aplikacija potvrđuje da nakon prvog health zahtjeva drugi `/health*` zahtjev dobija `429` prije global `InstallSetupGuard`; readiness kontroler se ne poziva.
- `src/common/request-context/http-server-resource-budget.spec.ts` — eksplicitne Node postavke, header-count overflow prije dispatcha, `431` za header block iznad 16 KiB i Node `drop` event kada treća TCP veza prelazi testni cap od dvije.
- `src/common/global-http-policy/global-http-rate-limit.integration.spec.ts` — registrovana real-Redis acceptance matrica za dvije limiter replike: opšti shared budget, health shared bucket i složeni health ingress koji troši oba Redis namespacea. Lokalno je real-Redis suite `skipped` jer sandbox nema `REDIS_HOST`; ne prikazuje se kao passed.
- `scripts/check-backend-wiring.test.mjs` — tačne anonimne health GET rute, `bodyParser: false`, limiter prije parsera, resource-budget prije `listen()`, te negativni fixtures za implicitni parser i pogrešan redoslijed.
- `scripts/check-container-contract.test.mjs` — health cap mora biti u `x-app-environment: &app-environment`, a i backend i worker moraju naslijediti taj anchor.

## Lokalna provjera

Posljednji lokalni prolazi na W9.9 radnoj kopiji:

- Fokusirani Jest: **9 suiteova passed / 1 real-Redis suite skipped; 79 passed / 3 skipped**. Uključuje limiter configuration/model/middleware/bootstrap, health controller/setup gate, Node budget i shutdown hook. Redis integration je skip zbog nedostupnog `REDIS_HOST`.
- Backend build (`npm run build`) — passed.
- Backend lint (`npm run lint`, ESLint `--max-warnings=0`) — passed.
- `npm run test:wiring` — prvi pokušaj sa podrazumijevanim heapom stao je na Node heap OOM nakon `worker.module.spec.ts` i `scheduled-jobs.wiring.spec.ts`; retry sa `NODE_OPTIONS=--max-old-space-size=4096` prošao je **5 suiteova / 14 testova**.
- Statički backend wiring guard je prošao za **99 controllera / 642 rute** i `scripts/check-backend-wiring.test.mjs` **18/18**.
- `npm run test:integration-harness` — **34/34**; real-Redis W9.9 spec je prisutan u CI registration.
- `node --test scripts/e2e-spec-selection.test.mjs` — **24/24**; promjene ingress/resource-budget/deployment mapiraju na sigurnosni smoke, ali browser nije pokrenut lokalno.
- `npm run container:check` i `npm run container:test` — **11/11**; ovo provjerava Compose/security statiku, ne build/pokretanje Docker imagea.
- `npm run audit:traceability` — **700/700** (490 zatvoreno / 210 otvoreno); audit guard testovi **24/24**.
- Docs guard — **32 stranice / 8 prijevoda / 10 provjera**; docs guard testovi **9/9**. `git diff --check` — passed.
- Puni backend `npm test -- --ci --coverage=false` nije pokrenut lokalno; konačni acceptance je potvrđen kasnijim PR CI-jem navedenim u završnom addendumu ispod.

### Neuspjeli lokalni pokušaji i korekcije

- Middleware test je prvo dobio `404` za `HEAD /health/worker` jer Express test fixture nije registrovao taj handler; dodat je isti route u fixture i test je prošao.
- Resource-budget test je prvobitno očekivao `200` za overflow header count; stvarni Node v22 server je odbio zahtjev sa `400` prije route dispatcha. Test sada provjerava stvarno Node ponašanje (`400`, handler nije pozvan), a finalni resource suite je **4/4**.
- Prvi container-contract test fixture nije sadržao health quota u shared app environment; fixture je poravnat sa stvarnim `x-app-environment` anchorom/backend-worker aliases, a konačni check je **11/11**.
- Prvi wiring-negative fixture nije postavljao late resource-budget call na stranu `listen()` gdje ga static guard očekuje; fixture je ispravljen, a finalni static guard je **18/18**.

Sandbox tada nije imao `REDIS_HOST`, `DATABASE_URL`, `redis-server` ni `docker`; zato lokalno nisu izvršeni PostgreSQL/Redis acceptance, container runtime test ni deploy/edge smoke. Stvarni CI acceptance je naknadno prošao na PR runu `51460517619` i Perf/k6 runu `51460517504`; production edge rollout nije dio repo acceptancea.

## CI i prethodni neuspjeli pokušaj

W9.9 je uključen u PR #242. Prvi CI pokušaj za head `380eb8ccd727fffac740c650b64c454aaa5179f3` bio je run [`51451523400`](https://github.com/mudzy992/help-desk-enterprise/actions/runs/51451523400), uz Perf smoke [`51451523448`](https://github.com/mudzy992/help-desk-enterprise/actions/runs/51451523448). Docs, frontend i container/supply-chain prošli su; backend full-suite job našao je test-platform razliku: `http-server-resource-budget.spec.ts` očekivao `400` za `maxHeadersCount` overflow, a CI Node runtime ispravno je vratio `431`. Route dispatch nije dostignut, ali assertion je pao. Test je ažuriran da prihvati Node parser rejection `400` ili standardni `431`, i i dalje zahtijeva da handler ne bude pozvan; retry lokalno je **4/4** i lint je passed. PG/Redis integration i Perf runs su otkazani nakon što je backend assertion mismatch pronađen; ne računaju se kao passed.

Drugi pokušaj na headu `151937be3174a82d3da7b9a17cdbad4b758efa17` bio je PR run [`51453127511`](https://github.com/mudzy992/help-desk-enterprise/actions/runs/51453127511) i Perf run [`51453127606`](https://github.com/mudzy992/help-desk-enterprise/actions/runs/51453127606). Backend full suite, frontend, Docs, container/supply-chain, E2E critical flows i k6 Perf smoke prošli su. Real PostgreSQL + Redis job je izvršio **163/164 suiteova**; jedini neuspjeh je bio testna očekivana vrijednost general countera `5` naspram `6`. Redis atomically saturates at `requestsPerWindow + 1` (`5 + 1 = 6`) during parallel blocked hits; limit outcome (3 allowed health hits and 4 rejected) matched the contract. Integration assertion je ažuriran na `6` uz komentar o saturation contractu; lokalni sandbox tada nije imao real Redis da izvrši taj suite. U tom trenutku acceptance je čekao novi PR run; završni prolaz je naveden u addendumu ispod.

Raniji PR #242 W9.8-only head `34c28784d1e7a993e0071d23c0f8df92a253108c` imao je CI run [`51440041566`](https://github.com/mudzy992/help-desk-enterprise/actions/runs/51440041566): backend build/full test, PostgreSQL + Redis integration, container/supply-chain, Docs, frontend i Perf smoke prošli su; `E2E critical flows` pao je u jednom testu (6 passed, 1 failed, 21 skipped) i `CI gate` je pao. Check annotation navodi runner-side timeout za `GET /organizational-units/tree` (`UND_ERR_CONNECT_TIMEOUT`, 10 s) prema `api.desk.ba101.top`; nije bilo assertion failurea u W9.9 kodu jer W9.9 tada još nije bio u PR-u. Pokušaj preuzimanja loga davao je `EOF`, pa je uzrok klasifikovan iz check annotation. Taj run nije acceptance za ovu promjenu.

### Završni W9.9 acceptance

Kasniji ispravljeni PR head `6c1bce2abf6b0fd5170baecd3a2db93eaf91c763` prošao je CI run [`51460517619`](https://github.com/mudzy992/help-desk-enterprise/actions/runs/51460517619), uključujući real PostgreSQL + Redis integration job `159040720843`, te Perf/k6 run [`51460517504`](https://github.com/mudzy992/help-desk-enterprise/actions/runs/51460517504). PR #242 je mergean na `master` kao `fbd767a1c612e2fd010fc31ff2e262f87420710d`; post-merge CI [`51467132871`](https://github.com/mudzy992/help-desk-enterprise/actions/runs/51467132871) također je zelen. Time je raniji integration assertion `5` naspram Redis bounded-counter vrijednosti `6` razriješen u CI-tested correctionu. **`BA-health-09` je zatvoren u W9.9.** Post-merge CI integration posao je preskočen po push-event pravilima; realni integration acceptance je PR run iznad. Nema tvrdnje o vanjskom WAF/CDN deploymentu.

## Status registra i rollout

- `BA-health-09` je zatvoren nakon zelenog PR CI/PG+Redis acceptancea; `BA-health-10` i `BA-health-11`–`BA-health-14` ostaju izvan ovog paketa.
- Nema schema promjene ni migracije. Nema API payload promjene ni klijentske migracije.
- Produkcija mora zadržati isti validni `GLOBAL_HTTP_RATE_LIMIT_KEY_SECRET` na svim API replikama, `TRUST_PROXY` mora odgovarati stvarnom trusted proxy lancu, a orchestration polling/NAT zbir ne smije premašiti 300 health zahtjeva/IP/minutu. Vanjski WAF/CDN/Traefik podešavanja i produkcijski rollout nisu dokazani ovom lokalnom provjerom.
- Rollback je prethodni backend artifact/commit; limiter env var se može vratiti na default, ali health quota se ne smije podizati iznad hard ceiling 300. Break-glass disable gasi i opšti i health limiter, pa zahtijeva incident approval i restart.

## Sljedeći paket

**Sljedeći paket u trenutku W9.9 closeouta:** W9.10 — `BA-health-10` (P2), controller/delivery/cancellation/resource-leak integration acceptance; tadašnji aktivni testni rad i lokalni dokazi su u [paketu 505](505-w910-ba-health-10-controller-delivery-resource-leaks.md). W9.10 je naknadno zatvoren nakon PR #243 real-service acceptancea i mergea; konačni CI/merge dokaz je u paketu 505 i [trenutnom handoffu](../EXECUTION-PLAN-REMAINING.md). W9.11–W9.15 su kasnije zatvoreni; sljedeći nezapočeti paket je W9.16 (`BA-obs-02`, P1). Prije implementacije ponoviti Fazu 0 prema [živom handoffu](../EXECUTION-PLAN-REMAINING.md).
