# Pozadinski audit 39 — `health`

**Status:** audit završen  
**Datum:** 2026-10-23  
**Rizik modula:** visok  
**Baseline ocjena:** **5,64/10**  
**Nalazi:** 1 P1, 9 P2, 4 P3

## 1. Izvršni sažetak

`health` pruža tri anonimna operativna endpointa: procesni liveness (`/health`), dependency + API lifecycle readiness (`/health/ready`) i starost worker heartbeata (`/health/worker`). Pure probe helperi se koriste i u worker health CLI-ju i dijelovima `ops-health` modula. Docker Compose backend healthcheck koristi readiness, a worker kontejner poseban CLI heartbeat check. W9.8 dodaje API-only startup/drain state; worker Redis lifecycle ostaje odvojen.

Baseline je **5,64/10**. Osnova je razumna: liveness ne zavisi od eksternih sistema; readiness zahtijeva i bazu i Redis; greške ne iznose hostove/poruke; neuspjeh vraća 503; probe imaju vremenski budžet; burstovi se dedupliciraju petosekundnim per-instance cacheom; heartbeat je TTL-ovan i nedostajući/nevalidan/stale timestamp pada; direktni suite je 6/6 zelen.

Na baselineu audita, `withTimeout()` je samo prestajao čekati kroz `Promise.race`, ali nije otkazivao originalnu DB/Redis operaciju. Javni readiness endpoint svakih pet sekundi mogao je pokrenuti novu operaciju dok prethodne ostaju blokirane. Kod hung mreže/drivera to je akumuliralo Prisma pool work/Redis zahtjeve i moglo pretvoriti dependency incident ili probe flood u iscrpljenje resursa upravo u procesu koji treba ostati dijagnostički dostupan. Timeout nije bio stvarni execution deadline.

W9.1 (`BA-health-01`) sada prosljeđuje `AbortSignal`, ograničava PostgreSQL rad lokalnim `statement_timeout`-om i transaction/pool limitima te Redis readiness rad obavlja na isključivoj vezi koja se zatvara na abort. Jedinični red/green dokaz i stvarni PostgreSQL/Redis cancellation + recovery suiteovi nalaze se u [paketu 496](../implementation/496-w91-ba-health-01-probe-cancellation.md). PR CI retry `51056443190` i disposable PostgreSQL + Redis job `157641582802` prošli su. PR #233 je naknadno mergean kao `10b83e594d499d7cfdba13d27db4d965c15b79c4`; post-merge CI `51071904197` je prošao, uz PG/Redis skip po scopeu (stvarna integracija je PR job iznad). Nalaz je zatvoren u W9.1. Lokalno integracijsko okruženje nije dostupno, pa je CI integration job dokaz.

Dodatno, worker evaluator timestamp iz budućnosti pretvara u age 0, pa budući/korumpirani heartbeat može označavati mrtav worker zdravim dok zidni sat ne stigne timestamp. `/health/worker` koristi hardkodiranih 120 sekundi umjesto konfigurisanog `private.ops.thresholds.workerHeartbeatStaleSeconds`, zbog čega javni/Docker i administrativni health mogu proturječiti. Ruta nije setup-gate exempt, pa tokom setupa ili DB outagea može vratiti setup/DB odgovor umjesto worker stanja. Audit baseline je readiness opisao kao `SELECT 1` + Redis `PING`; W9.6 je evidentirao i na stvarnom PostgreSQL-u provjerio postojeći schema/migration sentinel i potrebni `AppSetting` write/read/rollback probe. Redis PING i dalje ne dokazuje TTL/pub-sub/BullMQ capability matrix, a startup/drain stanje ostaje zaseban nedostatak.

Na audit baselineu nedostajali su rate limit/edge politika, `Cache-Control: no-store`, lokalno failure logging/metrika, controller HTTP dokazivost i deployment-contract testovi. W9.9 je zatvorio ingress/resource budget, W9.10 je dodao stvarni controller/HTTP/DB/Redis/BullMQ acceptance, a W9.11 je zatvorio health response cache-control ugovor. W9.13 zatvoren je nakon final-head PR #246 CI-ja s disposable PostgreSQL + Redis acceptanceom, Perf-a, merge commit-a `db927a02f846dc0e3ac77355269f437a62aae815` i uspješnog post-merge master CI-ja `51675120748`. Post-merge E2E critical flows prošao je; PostgreSQL + Redis job bio je skipped po push-scopeu, pa je PR integration job `159724060353` acceptance dokaz. Nema potvrđenog produkcijskog deploymenta. W9.14 (`BA-health-14`) zatvoren je nakon PR #248 final-head CI `51764679396` s realnim PostgreSQL + Redis jobom `160027851414`, Perf `51764679406`, merge commitom `084d1065910cb876f129eaf246886b160120c145` i post-merge master CI `51768141535`. Post-merge E2E critical flows `160041892882` i CI gate `160046834836` prošli su; post-merge PostgreSQL + Redis job `160038997124` bio je skipped po push-scopeu, pa je PR integration job acceptance dokaz. Detalji su u [paketu 509](../implementation/509-w914-ba-health-14-probe-telemetry.md).

## 2. Opseg i inventar

- baseline audit inventory: 3 produkcijska TypeScript fajla; W9.8 dodaje `api-lifecycle.service.ts` i bootstrap wiring u `main.ts`;
- osnovni audit je imao 1 direktni spec; health endpointi sada imaju lifecycle/probe/controller/setup-gate pokrivač;
- 184 direktno izmjerena baseline produkcijska LOC (registar navodi 187; W9.8 LOC nije retroaktivno pribrojan);
- 1 controller i 1 injectable API lifecycle service;
- 3 javna GET endpointa;
- cross-module upotreba helpera u `ops-health` i worker health CLI-ju;
- Docker Compose backend i worker healthcheck integracija;
- nema Prisma modela, write API-ja niti korisničkog poslovnog stanja.

`ops-health` alarm engine i administrativni dashboard su zasebna audit jedinica 41. Ovdje se ocjenjuju javni probe ugovor, helperi i deployment health integration.

## 3. Liveness

`GET /health` vraća statični `{status:'ok'}`. To je pravilan process liveness model: ne treba restartovati zdrav proces samo zato što su DB/Redis privremeno nedostupni. Ruta je setup-exempt i može odgovoriti prije završene instalacije.

Ipak odgovor ne dokazuje event-loop responsiveness pod značajnim lagom osim same sposobnosti HTTP handlera da se izvrši. To je prihvatljivo za liveness, dok event-loop signal pripada metrics/ops-health sloju. Nedostaju eksplicitni `Cache-Control: no-store`, `Pragma` i stable content-type/response contract testovi. Shared proxy/monitor ne bi smio posluživati cacheirani health odgovor.

Baseline nije imao shutdown/draining stanje: tokom graceful shutdowna readiness je mogao ostati 200 dok server još prima zahtjeve i resursi se zatvaraju. W9.8 dodaje per-process API lifecycle (`starting` → `ready` → `draining`): readiness ostaje 503 dok `listen()` ne završi, a SIGINT/SIGTERM listener se registruje prije Nest shutdown hooka i sinhrono spušta readiness prije Nest teardowna. Liveness ostaje nezavisan i 200 tokom drain-a. Worker lifecycle ostaje zaseban Redis ugovor; nema zajedničkog stanja između API-ja i workera.

## 4. Readiness semantika

`GET /health/ready` više nije samo `SELECT 1` + Redis `PING`. Produkcijski ugovor je:

- `SELECT 1` preko Prisma potvrđuje dostupnost DB konekcije;
- schema sentinel iz `schemaCompatibilityQuery()` traži očekivanu posljednju uspješno primijenjenu migraciju i odbija svaku nedovršenu/nepovučenu migraciju;
- `AppSetting` probe radi `INSERT` + čitanje nazad unutar transakcije koja se namjerno rollbackuje, pa ne ostavlja red;
- Redis `PING` provjerava osnovnu dostupnost;
- izolirani queue write probe provjerava da se readiness posao može dodati/pročitati/ukloniti;
- audit-anchor i WebSocket adapter stanja ostaju fatalne provjere;
- API lifecycle `starting`/`draining` je fatalan (`checks.lifecycle=fail`, 503); dependency checkovi se tada ne pokreću i označeni su `not_checked`, pa se drain signal ne zadržava iza probeova koji se zatvaraju; `ready` je jedino stanje koje može ostati u rotaciji;
- DB/schema/Redis/audit/adapter/lifecycle kvar daje 503; neuspjeh DB write ili queue write provjere je `degraded` i ostaje 200 samo dok lifecycle `ready`;
- dependency probeovi su vremenski ograničeni i cacheiraju se pet sekundi; adapter i lifecycle se čitaju uživo, tako da cache ne odlaže njihov pad/oporavak.

`BA-health-06` se pokazao kao zastarjela tvrdnja o produkcijskom kodu: sentinel i `AppSetting` write/read/rollback već su bili u runtime-u (W1.2/W1.10), ali audit ih nije evidentirao, a readiness sentinel nije imao direktan stvarni PostgreSQL integration test. W9.6 izdvaja istu schema provjeru u testabilan helper i dodaje CI integration dokaz. To zatvara nedostatak dokazivosti, ne uvodi novu API semantiku.

Readiness sada dokazuje odabranu kompatibilnost migracijskog ledgera i jednu potrebnu aplikacijsku DML putanju. To nije dokaz da je svaka kolona/model kompatibilna niti zamjena za sve business query testove. `expectedSchemaMigration` mora ostati sinhronizovan s najnovijom migracijom; `db:migration-policy:check` štiti taj pin. W9.7 zatvara Redis command/capability dokaz kroz stvarnu CI matricu; W9.8 zatvara per-process startup/drain readiness state. Širi pokrivač svih aplikacijskih upita ostaje van ova dva nalaza.

Readiness rezultat se cacheira pet sekundi. To štiti dependencyje od burstova, ali omogućava do pet sekundi stale-successa nakon outagea i stale-failurea nakon oporavka. To je uglavnom razuman tradeoff, ali treba biti dokumentovan u orchestrator failureThreshold/interval budžetu.

**W9.6 (BA-health-06, P2; CI zelen na implementacijskom SHA-u `c2af21f`):** real PostgreSQL test prolazi kroz produkcijski schema helper na migriranoj bazi i `AppSetting` write/read/rollback probe. Transaction-local fixture koji samo zasjenjuje `_prisma_migrations` provjerava missing latest sentinel, nedovršen migration, rollback i nedostupan migration ledger bez mijenjanja `public` schema/ledger podataka. Svaka nekompatibilna varijanta se sanitizovano mapira u `checks.schema=fail`, ukupni readiness `fail` i preskače DB write probe. PostgreSQL + Redis CI integration job `158571034059` prošao je na runu `51322884835` (attempt 2). E2E retry je prošao: 28/28; prvi pokušaj je imao jedan runner-side `UND_ERR_CONNECT_TIMEOUT` do `/auth/login`, bez reprodukovanog schema assertion pada. Perf run `51322884794` je prošao. Potpuni closeout i CI status evidentirani su u [paketu 501](../implementation/501-w96-ba-health-06-schema-readiness.md). PR #239 je naknadno mergean kao `f60b7bfc3f81c248ed3a182553cd1c0180504b1a`; status „PR otvoren" u paketu 501 je historijski pre-merge snapshot.

**W9.7 (BA-health-07, zatvoreno):** novi registrirani integration matrix koristi stvarni Redis 7.4.2 i zasebnog ACL identiteta iz repozitorijskog policyja `ops/redis-acl.line` — ne kopiju live produkcijskog ACL-a. Live ACL koji je operater dostavio koristi `~production:servicedesk:*` / `~bull:production:servicedesk:*` (i staging ekvivalente), `&*` i `+@all` uz deny-listu opasnih komandi; time već dopušta potrebne Redis capabilityje i širi je od CI fixture command/channel allowlista. Matrica koristi UUID-scoped ključeve pod `production:servicedesk:` i queue keys pod `bull:production:servicedesk:`, što odgovara live key namespace obliku; CI testni identitet provjerava repozitorijski uži command/channel policy, ne identičnost live ACL-a. Četiri slučaja dokazuju SET/TTL/GET/expiry/DEL i key-prefix izolaciju, BullMQ add/read/remove i queue-prefix izolaciju, application-channel SUBSCRIBE/PUBLISH te Socket.IO subscriptions i real room-channel Pub/Sub echo. PR CI `51358424394` attempt 2, uključujući PostgreSQL + Redis job `158693766131`, E2E `158693764261`, CI gate `158701801829` i Perf `51358424613`, prošao je; post-merge CI `51367328023` također je prošao (E2E `158707168617`, CI gate `158715681678`; integration je preskočen po change-scopeu). PR #240 je mergean kao `b283a1b9962ec4dae32a2c133253f747ec9685dc`. Lokalni real-Redis testovi su prošli 4/4, harness **33/33**, ACL fixture **2/2**, targeted ESLint i wiring **99/642**. Live ACL i produkcijsko readiness ponašanje nisu mijenjani. [Paket 502](../implementation/502-w97-ba-health-07-redis-capability-matrix.md) ostaje historijski pre-merge snapshot i nije retroaktivno izmijenjen.

**W9.8 (BA-health-08, zatvoreno; PR #241 mergean):** `ApiLifecycleService` čuva `starting`/`ready`/`draining` per API process. Main bootstrap označava `ready` tek nakon što `application.listen()` uspije; SIGINT/SIGTERM drain listener se `prependOnceListener`-om registruje prije `enableShutdownHooks()`, a Nest `beforeApplicationShutdown` pokriva i programatski `app.close()`. `/health/ready` dodaje `lifecycle` i `checks.lifecycle`; u `starting` i `draining` odmah vraća 503 sa dependency checkovima `not_checked`, bez čekanja na probeove koji mogu biti usred gašenja. U `ready` zadržava postojeću dependency semantiku. `/health` liveness i worker Redis lifecycle ostaju odvojeni. Lokalni Nest HTTP/lifecycle skup prošao je **5 suiteova / 40 testova**, wiring **5 suiteova / 14 testova**, backend build, puni ESLint i wiring **99/642**; traceability, Docs guard i njihovi testovi su prošli. PR [#241](https://github.com/mudzy992/help-desk-enterprise/pull/241) na implementacijskom SHA-u `3706352603cc51ad998159892319cb8770301d3d` prošao je [CI `51392950078`](https://github.com/mudzy992/help-desk-enterprise/actions/runs/51392950078) i [Perf `51392950022`](https://github.com/mudzy992/help-desk-enterprise/actions/runs/51392950022) na head SHA-u `1606b6e44e5c08aa3322118bff46857220b6b91b`; PR je mergean u `master` kao [`163a31fe5c106a237e14084260b3434d8284f3e4`](https://github.com/mudzy992/help-desk-enterprise/commit/163a31fe5c106a237e14084260b3434d8284f3e4). Post-merge CI [`51401285263`](https://github.com/mudzy992/help-desk-enterprise/actions/runs/51401285263) na merge SHA-u imao je neuspješan attempt 1: E2E global setup nije dobio `/health/e2e-target` attestation (`E2E_TARGET_ATTESTATION_UNAVAILABLE`) i nijedan spec nije izvršen; check-run je istovremeno zabilježio povremene 10-sekundne `/health` timeout-e samo sa GitHub runner putanje. Isti SHA je na attemptu 2 prošao E2E **27 passed / 0 failed / 0 skipped / 1 flaky koji je prošao retry** i CI gate; konačni run je **success**. Post-merge PostgreSQL + Redis job je `skipped` po push-event workflow pravilu; stvarni integration dokaz je PR job `158792312994`, koji je passed. E2E install wizard, read-only/settings inventories, AppSetting repair i disable-email jobovi su `skipped` jer zahtijevaju posebne dispatch opcije; opt-in actor-provisioning koraci takođe nisu izvršeni. Tačan underlying uzrok privremeno nedostupnog attestation odgovora (deploy/restart naspram mrežne putanje) nije utvrđen; ne pripisuje se lifecycle regresiji niti se timeouti predstavljaju kao dokaz korisničke mrežne nedostupnosti. Nema potvrđenog produkcijskog deploymenta. Puni closeout, uključujući lokalni heap OOM limit i sve preskočene provjere, nalazi se u [paketu 503](../implementation/503-w98-ba-health-08-api-lifecycle-readiness.md).

## 5. Timeout bez otkazivanja — P1

Na baselineu je `withTimeout` koristio `Promise.race([work(), timer])` i čistio samo timer. Kada je timer pobjeđivao, `work()` nastavljao je raditi. Helper nije primao `AbortSignal`, nije koristio driver query timeout i nije prekidao socket/request.

Posljedice:

1. hung Prisma query zadržava connection/pool waiter i nakon HTTP 503;
2. petosekundni cache dopušta novu hung query svakih pet sekundi;
3. javni monitor ili napadač može održavati stalno stvaranje worka;
4. više API replika multiplicira problem;
5. dependency incident može prerasti u pool/memory/event-listener iscrpljenje;
6. naknadni business requestovi mogu ostati bez pool kapaciteta;
7. probe timeout stvara lažan osjećaj da je resource budget zatvoren.

W9.1 zatvara `BA-health-01` za javne readiness DB/Redis probeove: generic helper prosljeđuje `AbortSignal`; javni DB probeovi koriste PostgreSQL `statement_timeout=1000ms`, Prisma `maxWait=500ms` i transaction timeout `1250ms`; Redis `PING`/heartbeat/queue probeovi koriste owned socket koji se zatvara pri abortu. Signal je kooperativan i driver deadline ostaje stvarna DB granica. Red/green test i real PostgreSQL/Redis cancellation + recovery suiteovi prošli su u PR CI runu `51056443190` (job `157641582802`); potpuni dokazi su u [paketu 496](../implementation/496-w91-ba-health-01-probe-cancellation.md).

Preklapanje nakon TTL-a je odvojeni `BA-health-02`: `CachedProbe` nije mijenjan u W9.1, koji zato nije tvrdio da je riješio novu probu pokrenutu dok prethodna još čeka. W9.2 je dodao single-flight/in-flight lifecycle i zatvorio nalaz; dokaz je u [paketu 497](../implementation/497-w92-ba-health-02-cached-probe-single-flight.md).

## 6. Ponašanje CachedProbe-a

`CachedProbe` cacheira Promise sa vremenskom oznakom početka probea. Unutar TTL-a spaja konkurentne monitore, ali je na početnom stanju nakon isteka TTL-a pokretao novu probu i dok je prethodna još bila u toku. W9.1 ograničava i otkazuje javni DB/Redis rad; W9.2 dodaje zaseban `inFlight` slot, pa ista Promise operacija ostaje single-flight i preko TTL granice. Po završetku ili grešci slot se čisti samo ako još pokazuje na isti Promise; nakon isteka TTL-a naredni poziv tada pokreće novu probu. Regresijski testovi i dokaz su u `health-probes.spec.ts` i [paketu 497](../implementation/497-w92-ba-health-02-cached-probe-single-flight.md). PR #235 CI run `51087093920` je zelen na testanom SHA-u `ccbfeb3bfcb8ab3c937657b379ffc76c234cbe66`; nalaz je zatvoren samo za `BA-health-02`.

Cache je per-process. Horizontalno skaliranje znači po jedan DB/Redis probe po instanci; vanjski flood i dalje prolazi kroz cijeli Nest/HTTP middleware stack, a cache nije cluster-wide limiter.

Na početnom stanju cache je imao tačan, sinhronizovan TTL i koristio zidni sat, pa clock rollback mogao produžiti freshness, a replike/orchestrator pollovi udarati dependencyje istovremeno. **W9.12** koristi monotonic `performance.now()` za proteklo vrijeme i primjenjuje deterministički testabilan, downward-only jitter od 0–10% osnovnog TTL-a po cache fillu. Za readiness TTL od 5.000 ms, životni vijek je ograničen na **4.500–5.000 ms**: jitter disperzira refresh replika, a nikad ne produžava maksimalni freshness budget. Postojeća single-flight semantika, uključujući cacheiranje dovršenog rejected Promise-a, ostaje nepromijenjena.

**W9.12 paketni acceptance (zatvoreno):** `health-probes.spec.ts` pokriva wall-clock rollback i deterministički tri-replica jitter; testovi su **22/22**. PR #245 finalni kodni head `06d072e1eae6c9514245278403e595e5e8b36bd4` prošao je CI `51621368357` (PostgreSQL + Redis job `159558079198`, E2E **28/28**, CI gate `159576817864`) i Perf/k6 `51621368289`; PR je mergean kao `c5d8cf293954bba9e30a9b759dc62f6302d87431`. Post-merge master CI `51627174804` prošao je E2E **28/28** i CI gate `159587314493`; PostgreSQL + Redis job `159577438034` bio je `skipped` po push-scope pravilu, pa se stvarni integration acceptance veže za PR job. Korisnik je potvrdio uspješan W9.12 produkcijski redeploy; prema potvrdi, post-merge E2E provjerava ciljni commit SHA i čeka podudaranje. Ova potvrda se ne odnosi na master izmjene integrisane nakon W9.12. Paket 507 sadrži potpuni dokaz.

## 7. Worker heartbeat tačnost

`GET /health/worker` čita jedan Redis key sa timeoutom i procjenjuje ISO timestamp. Missing, malformed i stariji od 120 sekundi vraćaju 503. Heartbeat writer piše svakih 10 sekundi sa TTL-om od jednog sata; to omogućava razlikovanje stale od missing stanja u drugim komponentama.

Ključni nedostaci:

- budući timestamp na audit baselineu koristio je `Math.max(0, age)`; W9.3 sada odbija skew iznad pola writer cadence-a;
- audit baseline nije definisao numerički maksimum future skew-a; W9.3 veže limit za heartbeat writer cadence;
- jedan zajednički key dokazuje da je najmanje jedan worker živ, ne da su sve očekivane replike žive;
- key ne nosi worker instance ID, boot ID, build SHA ili capability/queue coverage;
- na audit baselineu Redis nedostupnost i heartbeat odsustvo mapirali su se u isti fail/null (ispravljeno u W9.13);
- hardkodiranih 120 s može se razlikovati od operatorskog settings praga 30–900 s (ispravljeno u W9.4);
- na audit baselineu endpoint vraćao je tačnu starost anonimnom pozivaocu (ispravljeno u W9.13).

Future timestamp može nastati clock skewom, restoreom, ručnim pisanjem ili kompromitovanim Redis writerom i prikriti outage dugo vremena. Evaluator treba odbiti timestamp izvan eksplicitno ograničenog budućeg prozora.

**W9.3 policy addendum:** pošto writer cadence iznosi `workerHeartbeatIntervalMilliseconds = 10.000 ms`, dopušteni future offset je **polovina cadence-a = 5.000 ms**. Granica je inkluzivna; `+1 ms` iznad nje vraća `fail` i null starost. Mergeani W9.3 kod koristio je literalnih 5.000 ms; cadence-derived formula `workerHeartbeatIntervalMilliseconds / 2` zadržava isti limit, a lokalni test veže vrijednost za cadence. PR #236 CI [`51188133934`](https://github.com/mudzy992/help-desk-enterprise/actions/runs/51188133934) je prošao na SHA-u `f4998930c65f877f414398c8d45e4b9a349f5eca`, pa je formula refactor sada CI-verificiran. Operatorski stale prag (30–900 s) ne širi future-skew dopuštenje. Ovo numerički dovršava auditov ranije neprecizan izraz „mali skew”; detalji su u [W9.3 paketu 498](../implementation/498-w93-ba-health-03-future-heartbeat-rejection.md).

**W9.4 implementation addendum (zatvoreno nakon PR CI acceptancea):** `private.ops.thresholds.workerHeartbeatStaleSeconds` sada je zajednički izvor za `/health/worker` i DB-free worker CLI. PostgreSQL ostaje autoritativan; `SettingsService` best-effort zapisuje Redis mirror `ops:thresholds:worker-heartbeat-stale-seconds`, a startup/periodični cache sync ga obnavlja. HTTP i CLI čitaju isti mirror; nedostajuća/neispravna vrijednost koristi default 120 s, a registry opseg ostaje 30–900 s. Fokusirani contract/boundary testovi pokrivaju oba čitaoca i tačne granice. PR #236 CI [`51188133934`](https://github.com/mudzy992/help-desk-enterprise/actions/runs/51188133934) je **success**: backend build/test, PG+Redis integration, frontend build/test, Docs, container/supply-chain i CI gate prošli su; Perf [`51188133890`](https://github.com/mudzy992/help-desk-enterprise/actions/runs/51188133890) i mapirani E2E critical flows (28/28) prošli su. `BA-health-04` je zatvoreno u W9.4; bez DB migracije. U trenutku closeouta PR #236 još nije bio mergean; naknadno je mergean kao `aa3197777e3b11a133bf7637715f470e0cfc8623`, a post-merge CI `51280585865` je prošao. Deployment nije potvrđen. `BA-health-05` je zatvoren u W9.5 nakon PR CI/Perf acceptancea, mergea i potvrđenog post-merge deploy/E2E gatea; vidi [paket 500](../implementation/500-w95-ba-health-05-setup-gate-exemption.md).

**W9.13 closeout (BA-health-13; zatvoreno):** javni `GET /health/worker` više ne vraća `heartbeatAgeSeconds`, timestamp ni konfiguraciju. Fresh signal daje samo `{ status: 'ok' }`; neuspjeh vraća HTTP 503 i jednu zatvorenu, sanitizovanu kategoriju: `redis_unavailable`, `heartbeat_missing`, `heartbeat_stale` ili `heartbeat_invalid` (neispravan/future timestamp). Redis read exception ostaje različit od uspješnog Redis `MGET` bez ključa; response ne sadrži exception poruku, host, credentials ili sirovi heartbeat. Evaluator i dalje čuva starost za interne CLI/ops-health potrošače. Controller/unit regressioni prvo su pali na starom response-u; health modul je **8 suiteova / 67 testova passed**, a spojeni health + CLI + ops-health skup **10 suiteova / 87 testova passed**; **5 integration suiteova / 18 testova skipped** lokalno. Nema migracije. Code head PR CI `51666849349` i Perf `51666849291` prošli su; finalni PR head `194b338f9c0f7352bfcbc545a12f87a15a72a5cf` prošao je CI `51671214836` sa disposable PostgreSQL + Redis jobom `159724060353`, E2E critical flows `159727764102`, CI gate `159736400312` i Perf `51671214736`. PR #246 je mergean kao `db927a02f846dc0e3ac77355269f437a62aae815`; post-merge master CI `51675120748`, E2E critical flows `159740999038` i CI gate `159746066944` prošli su. Post-merge PostgreSQL + Redis job `159736811795` skipped je po push-scope pravilima, pa je PR integration job acceptance dokaz. E2E target wait/attestation nije produkcijski deployment dokaz. Scope reconciliation i procesni review caveat dokumentovani su u [paketu 508](../implementation/508-w913-ba-health-13-minimal-worker-health.md).

Za više workera i dalje je potreban per-instance leased heartbeat i expected/active replica agregat ili jasno dokumentovana semantika “barem jedan worker”.

## 8. Ograničenje početnog podešavanja i proturječnost usmjeravanja

Install allowlist izuzima `/health` i `/health/ready`, ali ne `/health/worker`. Prije završetka setupa worker probe zato može vratiti `SETUP_REQUIRED`. Kada baza nije dostupna, setup middleware može vratiti setup database 503 prije nego controller pročita Redis.

To proturječi namjeni anonimnog nezavisnog worker monitora. Monitor ne dobija worker status baš tokom install/DB incidenta kada je signal koristan. `/health/worker` treba biti eksplicitno setup-exempt ili se endpoint treba premjestiti iz API setup gatea. Test mora dokazati sve tri health rute kroz incomplete setup i DB outage.

**W9.5 (zatvoreno nakon CI i post-merge deploy acceptancea):** allowlist sadrži tačan `GET /health/worker` path; query string se normalizira prije poređenja, a druga HTTP metoda nije izuzeta. `InstallSetupGuard` se vraća prije `readCompletedAt()`, pa worker zahtjev ne čita setup stanje iz PostgreSQL-a. Nest HTTP test sa globalnim `APP_GUARD` provjerava `/health`, `/health/ready` i `/health/worker` u dva stanja: uz nedovršen setup i dostupnu health DB sve vraćaju 200; tokom DB outagea liveness/worker vraćaju 200, readiness vlastiti 503 sa `checks.database=fail` i zdravim simuliranim Redisom. Nijedan odgovor ne sadrži setup-gate kod ni interni DB host. Fokusirani lokalni skup je **6 suiteova / 34 testa passed**; `src/app.module.spec.ts` startup/wiring suite je **1 suite / 2 testa passed**.

PR #237 CI [`51292156480`](https://github.com/mudzy992/help-desk-enterprise/actions/runs/51292156480) je **success**, uključujući Backend PostgreSQL + Redis integration (**27m58s**), backend build/test, frontend, container/supply-chain, Docs guard, E2E critical flows i CI gate; Perf [`51292156535`](https://github.com/mudzy992/help-desk-enterprise/actions/runs/51292156535) je **success** sa svim k6 CI pragovima `ok`. PR #237 je mergean u `master` kao [`0a4ecff63c7945f50092c79856e60a3a9056df81`](https://github.com/mudzy992/help-desk-enterprise/commit/0a4ecff63c7945f50092c79856e60a3a9056df81). Post-merge master CI [`51297702772`](https://github.com/mudzy992/help-desk-enterprise/actions/runs/51297702772) je **success**; korak `Wait for the merged revision to be deployed` i mapirani E2E critical flows prošli su (E2E job **11m15s**). Deploy gate je prihvatio `/health` dokaz za očekivani merge SHA ili, prema ugovoru skripte, vrijeme pokretanja procesa poslije mergea. PR run je stvarni PostgreSQL/Redis acceptance; njegova integracija nije specifičan DB-outage test za W9.5. Lokalni DB/Redis outage slučaj koristi kontrolisane providere, a test ne dokazuje bootstrap procesa bez dostupne baze.

## 9. Ugovor o isporuci

Docker backend healthcheck koristi `/health/ready`, interval 15 s, timeout 5 s, 4 retries i start period 120 s. To je dobro usklađeno sa migracijama pri startupu. Worker koristi CLI koji čita isti heartbeat key, interval 30 s, timeout 10 s, 4 retries i start period 90 s.

Worker CLI timeout također ne otkazuje underlying Redis connect/get, ali proces odmah završava nakon rezultata, pa OS prekida resurse; to je manje opasno od dugotrajnog API procesa. CLI u catch ispisuje raw error message u container health log. To može izložiti Redis host/transport detalje operaterima koji imaju container pristup; nije javni leak, ali strukturirani klasifikovani reason bi bio bolji.

API health controller nema build/revision identitet — ispravno za javnu minimalnu rutu — ali deployment sistem nema zaseban authenticated provenance endpoint u ovom modulu koji potvrđuje da je nova verzija stvarno aktivna. To pripada observability/ops sloju.

## 10. Zloupotreba, predmemorija i površina izlaganja informacija

Audit baseline je imao anonimne endpoint-e bez rate limitera. Petosekundni probe cache ograničava DB/Redis frekvenciju, ali sam ne ograničava HTTP/event-loop/bandwidth trošak. W9.9 dodaje app-ingress zaštitu i Node HTTP resource budget opisan ispod. `/health` i dalje mora biti network-restricted ili zaštićen usklađenim edge/WAF burst pravilom ako je javna izloženost nepotrebna; vanjski edge vendor/policy nije konfigurisan ovim repozitorijem.

Readiness otkriva samo `database: ok/fail` i `redis: ok/fail`, bez hostova ili errora. To je dobar minimalni leak tradeoff, ali ipak anonimnom napadaču omogućava precizno vremensko mapiranje dependency outagea. `/health/worker` od W9.13 vraća samo `{ status: 'ok' }` ili `{ status: 'fail', reason: <zatvorena kategorija> }` i ne otkriva tačnu starost, timestamp, prag ni exception. Ako javni internet monitoring nije potreban, detaljne komponente mogu biti network-restricted, dok javna ruta vraća samo minimalni status i nužni worker-failure reason.

W9.11 postavlja `Cache-Control: no-store` za uspješne i neuspješne health odgovore, uključujući ingress rejection; stari odgovor se ne smije cacheirati u browseru, CDN-u ni shared proxyju. `Vary` nije potreban jer nema auth/personalizacije.

### W9.9 — zaštita javnog ingressa i bounded HTTP resursi (2026-10-29)

- `main.ts` eksplicitno isključuje Nest body parser (`bodyParser: false`), primjenjuje Node server limite prije `listen()` i montira globalni HTTP limiter prije JSON/urlencoded parsera. Wiring guard odbija uklanjanje `bodyParser: false`, pogrešan redoslijed parsera/limiter-a ili kasnu primjenu resource budgeta.
- `/health` i cijeli `/health/*` family i dalje su anonimni i nepromijenjeni kao controller routes. `GET`/`HEAD` su dozvoljeni; `OPTIONS` prolazi samo kao CORS preflight koji traži `GET`/`HEAD`. Ostale metode se odbijaju sa `405`/`Allow`; deklarisani ili transfer-encoded body se odbija sa `413` i `Connection: close`, prije body parsera ili Nest guarda.
- Svaki health request troši postojeći opšti **3.000/IP/60 s** budžet i zasebni zdravstveni **300/IP/fiksnih 60 s** budžet. Loader ima hard ceiling 300; health Redis namespace je odvojen, HMAC identiteti su ograničeni na 10.000 + overflow field, a procesni fallback na 2.000 + overflow bucket po instanci. U Redis outage stanju fallback nije cluster-wide.
- IP dolazi iz Express `request.ip` prema `TRUST_PROXY`; limiter ne parsira `X-Forwarded-For`. Edge/proxy mora postaviti pouzdan hop count tačno. Dodatni WAF/CDN burst/cache policy ostaje deploy/operator odgovornost i ne zamjenjuje app limiter.
- Node server budžet: 16 KiB header block, 100 header polja, `headersTimeout=10 s`, `requestTimeout=180 s`, `keepAliveTimeout=5 s`, 1.000 zahtjeva po socketu i 4.096 veza po API procesu. `server.timeout` ostaje nepromijenjen zbog dugotrajnih WebSocket veza. Precizne vrijednosti i rollout caveati su u [rate-limits.md §7](../../ops/rate-limits.md#72-node-http-server-resource-budget-w99).
- Uspješni response `no-store` header ostaje `BA-health-11`; ovaj nalaz pokriva ingress quota, request contract i Node resource cap, ne edge deployment konfiguraciju koju repo ne posjeduje.

## 11. Vidljivost sistema i dijagnostika incidenata

Na audit baselineu controller je sve dependency greške svodio na `fail` bez razlikovanja timeouta od connection/auth/query failurea. W9.14 implementacija dodaje procesno-lokalnu telemetriju; javni payload ostaje minimalan. Interni signali obuhvataju:

- probe duration i outcome po dependencyju;
- timeout/cancel/error category;
- in-flight i abandoned operation count;
- cache hit/miss/stale-success;
- heartbeat missing/stale/future/malformed;
- readiness transition i drain reason.

Ops-health ima bogatije signale, ali javni readiness code ne emituje vlastiti dokaz da failure mapping radi. Tokom totalnog ops-health/worker incidenta API lokalne metrike/logovi su posljednja linija.

## 12. Dokazi testiranja

**Audit baseline (2026-10-23):**

Pokrenuto:

```bash
cd backend
npm test -- --runInBand --runTestsByPath \
  src/modules/health/health-probes.spec.ts
```

Rezultat: **1/1 suite prošao; 6/6 testova prošlo**.

Dokazano je:

- readiness zahtijeva oba dependencyja;
- error detalj se ne vraća;
- nominalni hanging dependency vraća fail nakon timer racea;
- fast work prolazi;
- heartbeat read retry helper;
- fresh/stale/missing/malformed heartbeat;
- CachedProbe TTL reuse.

Nije dokazano:

- stvarno otkazivanje underlying DB/Redis worka;
- da nakon timeouta nema akumulacije;
- controller HTTP 200/503/body/header behavior;
- setup gate za `/health/worker`;
- future timestamp/clock skew;
- configured threshold consistency;
- rejected/long-running cache, clock rollback i multi-instance behavior;
- Docker/Coolify health contract;
- startup/drain transition;
- schema mismatch i Redis write/BullMQ degradation.

**W9.1 addendum (2026-10-29):** regresijski testovi na baznom `health-probes.ts` iz SHA `0df851c6e83f286d13780a5de56b7f426c4064b9` dali su **11/14 prošlo, 3 palo**; nakon popravke lokalni health skup je **5 suiteova / 34 testa passed**, uz **2 integracijska suitea / 6 testova skipped** jer nema lokalnog PostgreSQL/Redis okruženja. Prvi PR CI `51050901026` pokrenuo je disposable integraciju (**160/161 suite prošao**) i otkrio samo pogrešno očekivanje testnog API-ja `Queue.getJob()` (`undefined`, ne `null`); greška je ispravljena. Retry na CI-tested kodu `70eee3826de70c13d68644adbd96fab8355f91bd` prošao je: PR CI `51056443190`, real PostgreSQL + Redis job `157641582802` **success** (28m49s; svi 161 registrirani suiteovi završeni bez greške), CI gate `157666157415` **success**; Perf smoke `51056443185` / job `157641379727` **success**. Mapirani E2E critical flows job `157645411332` prošao je **28/28, 0 failed/flaky/skipped**, ali je zabilježio 2 runner-side `/health` timeouta u završnoj probi; nijedan test nije pao, pa je to zabilježeno kao infrastrukturalno upozorenje, ne W9.1 regresija. Detalji svih jobova i preskakanja su u paketu 496.

**W9.9 implementation addendum (2026-10-29; istorijski pre-acceptance snapshot):** dodat je zaseban health IP budget, health method/body contract, Node HTTP resource budget i statički container/wiring guard. Putanja se klasifikuje case-insensitive prema Express default routing-u, uključujući `/HEALTH` regresiju. Lokalni fokusirani backend skup je **9 suiteova passed / 1 real-Redis suite skipped; 79 passed / 3 skipped**. Deterministični Express burst šalje 350 health poziva s jednog izvora i potvrđuje **300 handler poziva + 50 odgovora 429**; Node budget suite je **4/4**, uključujući header cap, 431 i connection-drop dokaz. `npm run test:wiring` uz heap 4.096 MB je **5 suiteova / 14 testova passed**; wiring manifest/check je **99 controllera / 642 rute**, static guard **18/18**. Container contract je **11/11**, integration runner harness **34/34**, E2E selector **24/24**, backend build/lint su zeleni, audit traceability **700/700** (490 zatvoreno / 210 otvoreno; testovi 24/24), Docs guard **32 stranice / 8 prijevoda / 10 provjera** i tests **9/9**. Lokalno nisu dostupni PostgreSQL, Redis ni Docker; novi real-Redis suite nije lokalno izvršen i CI acceptance se ne tvrdi.

W9.9 kod je commitan kao `c17c78d`; historija implementacije i ranijih CI pokušaja je u [paketu 504](../implementation/504-w99-ba-health-09-anonymous-health-ingress-budget.md). Prvi W9.9 run [`51451523400`](https://github.com/mudzy992/help-desk-enterprise/actions/runs/51451523400) otkrio je cross-Node parser status razliku u resource-budget testu: local `400`, hosted runtime `431`; test sada prihvata oba parser rejection statusa uz obavezno odsustvo route dispatcha. Drugi run [`51453127511`](https://github.com/mudzy992/help-desk-enterprise/actions/runs/51453127511) na ispravljenom testu prošao je backend full suite, frontend, Docs, container/supply-chain i E2E critical flows (**passed**); Perf smoke [`51453127606`](https://github.com/mudzy992/help-desk-enterprise/actions/runs/51453127606) također je prošao. Real PostgreSQL + Redis run jedini je pao: **163/164 suiteova passed**, neuspješna W9.9 integration provjera očekivala je counter `5`, a Redis atomic saturation contract je ispravno vratio `requestsPerWindow + 1 = 6`. Assertion je promijenjen na `6`, a test-only correction je zatim prošao u završnom CI-ju ispod. Raniji PR #242 run [`51440041566`](https://github.com/mudzy992/help-desk-enterprise/actions/runs/51440041566) bio je na prethodnom W9.8-only SHA-u; backend/PG+Redis/container/docs/frontend/Perf su prošli, ali E2E je imao jedan `UND_ERR_CONNECT_TIMEOUT` za `GET /organizational-units/tree` iz GitHub runnera (**6 passed / 1 failed / 21 skipped**), pa CI gate nije prošao. Taj run nije acceptance za W9.9.

**W9.9 završni acceptance (2026-10-29):** ispravljeni PR head `6c1bce2abf6b0fd5170baecd3a2db93eaf91c763` prošao je CI [`51460517619`](https://github.com/mudzy992/help-desk-enterprise/actions/runs/51460517619), uključujući disposable real PostgreSQL + Redis job `159040720843`, te Perf/k6 [`51460517504`](https://github.com/mudzy992/help-desk-enterprise/actions/runs/51460517504). PR #242 je mergean kao `fbd767a1c612e2fd010fc31ff2e262f87420710d`; post-merge CI [`51467132871`](https://github.com/mudzy992/help-desk-enterprise/actions/runs/51467132871) je zelen. Time je `BA-health-09` zatvoren. Post-merge integration posao je bio skipped po push-event pravilima; stvarni PG/Redis acceptance je PR job iznad. Nema tvrdnje o vanjskom WAF/CDN deployu, a uspješni response `no-store` ostaje odvojeni BA-health-11 nalaz.

**W9.10 implementacijski status (završni closeout):** dodat je registrovani HTTP integration suite koji podiže produkcijski `HealthController` u stvarnom Nest HTTP serveru i koristi PostgreSQL, Redis i BullMQ. Test fixture namjerno daje healthy stub za WebSocket adapter, `integration` queue provider samo za testni prefix, a audit-anchor ostaje u podrazumijevanom disabled/ready stanju; BullMQ write/read/cleanup i Redis socket cancellation izvršavaju se nad stvarnim Redisom. Pokriveni su `/health`, `/health/ready`, `/health/worker`, startup/drain, tri istovremena locked-`AppSetting` readiness zahtjeva s degraded HTTP odgovorom i oporavkom te tri ponovljena `BLPOP` otkazivanja s provjerama PostgreSQL pool/transactiona, probe-rowa, queue cleanupa i Redis clienta. Lokalno: health moduli **8 suiteova / 59 testova passed**, **5 integration suiteova / 18 testova skipped**; W9.10 fokus **1 suite / 3 testa skipped** jer `PRIVACY_IT_DATABASE_URL` i `REDIS_HOST` nisu postavljeni. Build, ciljano ESLint i integration harness **35/35** prošli. Nema runtime/controller promjene ni DB migracije.

**W9.10 disposable PostgreSQL + Redis acceptance, merge i E2E evidence:** PR #243 CI [run `51571247202`](https://github.com/mudzy992/help-desk-enterprise/actions/runs/51571247202) na tested SHA `3baa71ef17b34bd4f232818659fc1146518c561e` bio je success; disposable-service job [`159390441480`](https://github.com/mudzy992/help-desk-enterprise/actions/runs/51571247202/job/159390441480) prošao je svih **165 registriranih suiteova**, uključujući W9.10 nad stvarnim PostgreSQL, Redis i BullMQ. Prvi integration pokušaj `51566211740` završio je **164/165**: test je odmah nakon outer timeouta provjeravao `workSettled`, prije asinkronog Redis socket zatvaranja i command-finalizer settlementa. Popravka sada čeka uklanjanje imenovanog klijenta iz `CLIENT LIST` i bounded-waita finalizer settlement.

Finalni PR head `350111ebb637477c386ebb726d4bff1be7a7befc` prošao je CI [`51576490038`](https://github.com/mudzy992/help-desk-enterprise/actions/runs/51576490038), **attempt 2 success**: disposable PG+Redis job [`159425776402`](https://github.com/mudzy992/help-desk-enterprise/actions/runs/51576490038/job/159425776402) prošao je **165/165**, E2E critical job `159425775987` i CI gate `159432049119` su success; Perf [`51576490077`](https://github.com/mudzy992/help-desk-enterprise/actions/runs/51576490077) je success. Attempt 1 E2E je imao runner `UND_ERR_CONNECT_TIMEOUT` prema `api.desk.ba101.top`; attempt 2 je prošao. PR #243 je mergean u `master` kao [`d4cb91099aaef81dc10a86e164db0a3d533923c9`](https://github.com/mudzy992/help-desk-enterprise/commit/d4cb91099aaef81dc10a86e164db0a3d533923c9). Post-merge push CI [`51584474038`](https://github.com/mudzy992/help-desk-enterprise/actions/runs/51584474038) je success; E2E deployment-wait i job `159438469385`, te CI gate `159444488085`, prošli su. PG+Redis posao je `skipped` prema push-event pravilima. Zaseban targeted E2E dispatch [`51587163744`](https://github.com/mudzy992/help-desk-enterprise/actions/runs/51587163744), `specs=10,18,22`, `retries=0`, je success (job `159444756027`, gate `159448759653`). To je opći smoke nad workflow-attested disposable okruženjem, ne health-controller acceptance; `health` je infra površina bez direktno mapiranog browser speca. Nema production deployment tvrdnje.

## 13. Pozitivni nalazi

1. Liveness je pravilno odvojen od dependency readinessa.
2. Readiness zahtijeva i DB i Redis.
3. Dependency probe se izvršavaju paralelno.
4. Failure vraća HTTP 503.
5. Javni odgovor ne iznosi host, exception ni version detalje.
6. Petosekundni cache single-flighta burst unutar TTL-a.
7. Missing/malformed/stale heartbeat pada.
8. Worker heartbeat ima periodični writer i TTL duži od stale praga.
9. Backend Docker healthcheck koristi readiness, ne liveness.
10. Worker Docker healthcheck koristi heartbeat CLI.
11. Startup period pokriva migracije/boot.
12. Direktni suite je potpuno zelen, 6/6.

## 14. Evidencija nalaza

| ID           | Severity | Nalaz                                                                                              | Status   |
| ------------ | -------- | -------------------------------------------------------------------------------------------------- | -------- |
| BA-health-01 | P1       | `withTimeout` ne otkazuje DB/Redis operaciju; javna periodična provjera može gomilati zaglavljene operacije     | zatvoreno (W9.1) |
| BA-health-02 | P2       | CachedProbe pokreće novu operaciju nakon TTL-a iako prethodna provjera još čeka          | zatvoreno (W9.2) |
| BA-health-03 | P2       | Vremenska oznaka signala radnika iz budućnosti svodi se na starost nula i može prikriti neaktivan proces                        | zatvoreno (W9.3) |
| BA-health-04 | P2       | Krajnja tačka/CLI radnika koristi fiksnih 120 s i može odstupati od konfigurisanog praga signala rada         | zatvoreno (W9.4) |
| BA-health-05 | P2       | `/health/worker` nije izuzeta od početnog podešavanja i tokom prekida baze ne daje nezavisan signal radnika    | zatvoreno (W9.5) |
| BA-health-06 | P2       | `SELECT 1` pri provjeri spremnosti ne potvrđuje kompatibilnost sheme/migracija ni potrebne aplikacijske upite              | zatvoreno (W9.6) |
| BA-health-07 | P2       | Redis `PING` ne potvrđuje upis, TTL, pub/sub ni mogućnosti BullMQ-a koje aplikacija zahtijeva                     | zatvoreno (W9.7; CI `51358424394`) |
| BA-health-08 | P2       | Nedostaje stanje dovršenog pokretanja i pražnjenja za sigurno postepeno puštanje nove verzije                          | zatvoreno (W9.8; PR CI `51392950078`; post-merge CI `51401285263` attempt 2) |
| BA-health-09 | P2       | Anonimnim rutama zdravlja nedostaje rubna zaštita, ograničenje učestalosti i čvrst budžet HTTP resursa                    | zatvoreno (W9.9; PR #242 CI `51460517619`, PG+Redis job `159040720843`, Perf `51460517504`; merge `fbd767a1c612e2fd010fc31ff2e262f87420710d`) |
| BA-health-10 | P2       | Nema integracijskih dokaza za kontroler, isporuku, otkazivanje ni curenje resursa                           | zatvoreno (W9.10; PR #243 merged) |
| BA-health-11 | P3       | Odgovori provjere zdravlja ne postavljaju izričito `Cache-Control: no-store`                               | zatvoreno (W9.11; PR #244, CI `51611145868`, Perf `51611145856`, merge `211e35ab8d6c7fed04fba974a81b6dfb17accef4`, post-merge CI `51616171618`) |
| BA-health-12 | P3       | CachedProbe koristi zidni sat; vraćanje sata unazad može produžiti predmemoriju, a replikama nedostaje vremenski pomak              | zatvoreno (W9.12; PR #245 CI `51621368357`, Perf `51621368289`, merge `c5d8cf293954bba9e30a9b759dc62f6302d87431`, post-merge CI `51627174804`) |
| BA-health-13 | P3       | Javna ruta radnika otkriva tačnu starost signala i ne razlikuje kvar Redisa od nedostajućeg signala | zatvoreno (W9.13; PR #246 merged as `db927a02f846dc0e3ac77355269f437a62aae815`; final-head CI `51671214836`, Perf `51671214736`, post-merge CI `51675120748`) |
| BA-health-14 | P3       | Nedostaju mjerne oznake i lokalni zapisi o kategoriji greške, trajanju, predmemoriji i otkazivanju provjere          | zatvoreno (W9.14; PR #248 merged; final-head CI/PG+Redis/Perf i post-merge CI passed) |

## 15. Ključne ispravke

- **01:** DB driver deadline/transaction bound, Redis owned socket cancellation i AbortSignal ugovor — implementirano i zatvoreno u W9.1 uz zeleni realni PostgreSQL/Redis CI integration dokaz.
- **02:** single-flight/overlap `CachedProbe` preko isteka TTL-a — implementirano i zatvoreno u W9.2 nakon zelenog PR CI-ja; detalji u [paketu 497](../implementation/497-w92-ba-health-02-cached-probe-single-flight.md).
- **03 (W9.3, zatvoreno):** evaluator odbija offset veći od polovine heartbeat writer cadence-a (trenutno 5.000 ms); tačna granica ostaje prihvatljiva. Mergeani kod je koristio 5.000 ms literal; cadence-derived formula iz intervala pisanja potvrđena je i lokalnim testom i PR #236 CI `51188133934` na SHA-u `f4998930c65f877f414398c8d45e4b9a349f5eca`. PR #235 je mergean kao `693e6dac`; historijski i aktuelni dokaz: [paket 498](../implementation/498-w93-ba-health-03-future-heartbeat-rejection.md).
- **04 (W9.4, zatvoreno):** registry postavka je PostgreSQL authority, Redis mirror je best-effort i dijele ga HTTP probe i DB-free CLI; default/range su 120 s / 30–900 s. Boundary/contract, backend suite i stvarna PG/Redis acceptance prolaze; PR #236 CI `51188133934` (uključujući container runtime Node check) i Perf `51188133890` su zeleni. Detalji: [paket 499](../implementation/499-w94-ba-health-04-configured-worker-staleness.md).
- **05 (W9.5, zatvoreno):** `/health/worker` je tačan `GET` setup izuzetak; `InstallSetupGuard` ne čita setup/DB stanje za health rute. Lokalni HTTP/startup test pokriva sva tri endpointa u incomplete-setup i DB-outage stanjima; fokusirani skup je **6 suiteova / 34 testa**, a AppModule startup/wiring suite **1 suite / 2 testa**. PR CI [`51292156480`](https://github.com/mudzy992/help-desk-enterprise/actions/runs/51292156480) i Perf [`51292156535`](https://github.com/mudzy992/help-desk-enterprise/actions/runs/51292156535) su zeleni, uključujući stvarni PostgreSQL/Redis integration; PR #237 je mergean kao `0a4ecff`. Post-merge CI [`51297702772`](https://github.com/mudzy992/help-desk-enterprise/actions/runs/51297702772) je prošao deploy wait i mapirani E2E critical flows.
- **06–08:** schema sentinel, potrebni Redis capability check te startup/drain readiness state.
- **09 (W9.9, zatvoreno):** poseban bounded health quota, HTTP method/body ingress policy, Node HTTP resource cap i route/wiring/container guardovi; PR #242 CI `51460517619` (realni PG+Redis job `159040720843`), Perf `51460517504` i merge `fbd767a1c612e2fd010fc31ff2e262f87420710d` potvrđeni su u završnom addendumu iznad.
- **10 (W9.10, zatvoreno):** HTTP controller/delivery/cancellation/resource-leak suite je dodat i registrovan; WebSocket adapter je healthy test stub, dok DB write/schema, Redis i BullMQ provjere idu preko stvarnih zavisnosti. PR #243 je mergean kao `d4cb91099aaef81dc10a86e164db0a3d533923c9`; finalni PR CI, 165/165 real-service suites i post-merge push CI su zeleni. Zaseban targeted E2E dispatch je opći smoke, ne health-specific acceptance. Lokalni skipovi nisu acceptance; nema production deployment tvrdnje.
- **11 (W9.11, zatvoreno):** rano Express ingress zaglavlje postavlja `Cache-Control: no-store` na cijelu `/health` porodicu, uključujući probe 503, ingress 429/405, Nest 404/500 i e2e-target odgovore. PR #244 na finalnom headu `96e6fe59266028c7403b0a2239fdb1ebd25ebff0` prošao je CI `51611145868` (PG+Redis job `159523807235`, E2E **28/28**, CI gate), Perf `51611145856`, mergean je kao `211e35ab8d6c7fed04fba974a81b6dfb17accef4`, a post-merge CI `51616171618` prošao je (E2E **28/28**). Nema potvrđenog produkcijskog deploymenta; detalji su u [paketu 506](../implementation/506-w911-ba-health-11-health-cache-control.md).
- **12 (W9.12, zatvoreno):** `CachedProbe` koristi monotonic `performance.now()` i bounded downward-only jitter od 0–10% po cache fillu (readiness TTL 4.500–5.000 ms). Red/green rollback i deterministički tri-replica testovi prolaze 22/22. PR #245 CI `51621368357` (real PostgreSQL + Redis job `159558079198`, E2E 28/28, CI gate `159576817864`), Perf/k6 `51621368289`, merge `c5d8cf293954bba9e30a9b759dc62f6302d87431` i post-merge CI `51627174804` (E2E 28/28, CI gate `159587314493`) prošli su. Post-merge PG+Redis job `159577438034` je skipped po push-scope pravilu; PR integration job je acceptance dokaz. Korisnik je potvrdio uspješan W9.12 produkcijski redeploy; prema potvrdi, post-merge E2E provjerava ciljni commit SHA i čeka podudaranje. Ova potvrda ne obuhvata master izmjene integrisane nakon W9.12. Detalji: [paket 507](../implementation/507-w912-ba-health-12-monotonic-clock-cache-jitter.md).
- **13 (W9.13, zatvoreno):** `/health/worker` sada vraća samo `{ status: 'ok' }` ili `{ status: 'fail', reason: <closed category> }`; tačna starost ostaje samo u internoj CLI/ops-health evaluaciji, a Redis outage se razlikuje od missing/stale/invalid heartbeat-a. Final-head PR CI/PG+Redis i Perf prošli su; PR #246 je mergean kao `db927a02f846dc0e3ac77355269f437a62aae815`, a post-merge CI `51675120748` i E2E critical flows su passed. Post-merge PG+Redis je skipped po change-scopeu; acceptance je PR job. Nema deployment tvrdnje. Detalji: [paket 508](../implementation/508-w913-ba-health-13-minimal-worker-health.md).
- **14 (W9.14, zatvoreno):** bounded process-local probe outcome/error kategorije i histogram trajanja, cache događaji, timeout/cancellation/in-flight/abandoned stanje te readiness/lifecycle transition logovi. Javni `/health/worker` ugovor i zatvorene kategorije ostali su nepromijenjeni. PR #248 final-head CI `51764679396` prošao je s PostgreSQL + Redis jobom `160027851414`; Perf `51764679406`, merge `084d1065910cb876f129eaf246886b160120c145` i post-merge CI `51768141535` (E2E `160041892882`, CI gate `160046834836`) prošli su. Post-merge PG+Redis job `160038997124` skipped je po push-scopeu; PR integration job je acceptance dokaz. Nema produkcijskog deploymenta. Detalji: §21 i [paket 509](../implementation/509-w914-ba-health-14-probe-telemetry.md).

## 16. Početna ocjena

| Presjek                      | Težina | Ocjena |
| ---------------------------- | -----: | -----: |
| A. Arhitektura i granice     |    10% |   6,60 |
| B. API i ugovori             |    12% |   6,00 |
| C. Auth/authz/scope          |    15% |   6,20 |
| D. Poslovna pravila/stanje   |    13% |   5,70 |
| E. Podaci/Prisma/transakcije |    13% |   5,10 |
| F. Sigurnost/privatnost      |    12% |   5,80 |
| G. Async/integracije         |     8% |   4,80 |
| H. Testovi/dokazivost        |    10% |   5,20 |
| I. Operativnost/perf.        |     7% |   4,50 |
| **Ukupno**                   | **100%** | **5,64/10** |

Ponderisani rezultat je približno **5,66/10**, konzervativno zaključen na **5,64/10** zbog P1 neotkazanih operacija u javnom probe toku. Postojeća separacija liveness/readiness, minimalni payload, Docker wiring i zeleni pure testovi sprečavaju nižu ocjenu.

## 17. Plan po fazama

### Faza 0 — sigurnosna osnova

Controller HTTP testovi, setup-gate matrica, future timestamp (W9.3 zatvoreno), configured threshold (W9.4 zatvoreno), long-running/rejected cache, resource-leak i Compose contract testovi.

### Faza 1 — strogi krajnji rokovi

Abort-aware helper, Prisma statement/query timeout, Redis command timeout i single-flight koji ne pokreće novi work dok stari nije završio/otkazan.

### Faza 2 — stanje spremnosti

Startup-complete, migration/schema sentinel, draining/preStop i dokumentovana Redis capability semantika.

### Faza 3 — model radnika

Future skew policy je zatvoren u W9.3 (limit = polovina writer cadence-a); formula je CI-verificirana u PR #236 runu `51188133934`. W9.4 implementira jedinstven stale-threshold source za endpoint/CLI i zatvoren je nakon green backend, PG/Redis, frontend, container/supply-chain, Docs, E2E, Perf i CI gateova u PR #236. Setup exemption i per-instance/expected-worker model ostaju otvoreni.

### Faza 4 — rubna zaštita i vidljivost sistema

No-store, bounded public/edge rate, aggregate/detail network policy, monotonic cache+jitter, probe metrics i transition logs.

### Faza 5 — završna kontrolna tačka

Unit/integration/deployment/load testovi zeleni na finalnom SHA-u; dokazati DB/Redis hang bez leaked worka, rolling drain bez prometa i tačan worker signal kroz setup/outage/clock-skew scenarije.

## 18. Prihvatanje i zaključak

1. Probe deadline stvarno prekida ili driver-level ograničava underlying operaciju.
2. Nema više od jednog istovremenog probe worka po dependencyju/instanci.
3. Future heartbeat koji prelazi polovinu 10-sekundnog writer cadence-a je fail; tačno 5.000 ms ostaje dozvoljeno.
4. Javni, CLI i ops-health koriste dosljedan threshold ili jasno različit dokumentovan ugovor.
5. Worker health ostaje dostupan tokom setupa i DB outagea.
6. Readiness dokazuje kompatibilnu schema/startup state i pada prije drain shutdowna.
7. Redis check odgovara stvarnim obaveznim capabilityjima bez štetnih side-effecta.
8. Javne rute imaju no-store i bounded edge abuse politiku.
9. Probe failurei su interno mjerljivi bez javnog curenja detalja.
10. Controller, cancellation, deployment i load matrica prolaze.

Modul ima korisnu i uglavnom pravilno razdvojenu osnovu, ali timeout koji ne otkazuje work je ozbiljna operativna zamka. Health check ne smije tokom incidenta postati izvor dodatnog incidenta. Iskren baseline je **5,64/10**.

## 19. W9.1 status — `BA-health-01` (2026-10-29)

Kod je u W9.1 izmijenjen da abortuje readiness Redis veze i stavi PostgreSQL probeove pod statement/transaction limite. Regresijski red/green dokaz, unit suiteovi, lokalno preskočena integracija, migration status i E2E odluka dokumentovani su u [paketu 496](../implementation/496-w91-ba-health-01-probe-cancellation.md). `CachedProbe` tada nije izmijenjen, pa je `BA-health-02` ostavljen za W9.2; njegovo kasnije zatvaranje nakon zelenog CI-ja je u [§20](#20-w92-closeout--ba-health-02-2026-10-29).

**Status zatvaranja:** `BA-health-01` je `zatvoreno (W9.1)` nakon zelenog PR CI-ja i stvarnog PostgreSQL + Redis integration joba: [`51056443190`](https://github.com/mudzy992/help-desk-enterprise/actions/runs/51056443190), PG/Redis job `157641582802`, CI gate `157666157415`. Prvi pokušaj `51050901026` i jedina assertion korekcija dokumentovani su u [paketu 496](../implementation/496-w91-ba-health-01-probe-cancellation.md). `BA-health-02` je zaseban nalaz za W9.2.

## 20. W9.2 closeout — `BA-health-02` (2026-10-29)

`CachedProbe` prati Promise koji je još u toku, odvojeno od TTL predmemorije: svaki poziv tokom rada dijeli isti Promise i nakon isteka TTL-a. Po uspjehu ili grešci (`resolve`/`reject`), in-flight slot se čisti samo ako još pokazuje na isti Promise; naredni poziv nakon isteka TTL-a tada pokreće novu probu. Starost predmemorije i postojeće ponašanje odbijenog Promise-a ostaju vezani za vrijeme početka probea. Ne mijenjaju se HTTP/API ugovor, DB/Redis integracija ni šema.

### Lokalni dokaz

- Prije izmjene: `health-probes.spec.ts` **14/14 prošao**.
- Dva nova deterministička slučaja (proba ostaje u toku nakon TTL-a; novi pokušaj nakon otkazivanja/odbijanja) oba su pala na starom kodu (**2 failed / 14 passed**) i prolaze nakon izmjene; ciljani spec **16/16 prošao**.
- Health modul: **5 skupova / 36 testova prošlo**; **2 integracijska skupa / 6 testova preskočeno** lokalno zbog nedostajućeg DB/Redis okruženja.
- `nest build`, ESLint izmijenjenih fajlova `--max-warnings=0`, wiring **99 controllera / 642 ruta**, traceability, Docs guard i `git diff --check` prošli su. Tačni brojevi lokalnih traceability/docs provjera nalaze se u [paketu 497](../implementation/497-w92-ba-health-02-cached-probe-single-flight.md).

### PR CI i zatvaranje

Kod je testiran na `ccbfeb3bfcb8ab3c937657b379ffc76c234cbe66` u PR [#235](https://github.com/mudzy992/help-desk-enterprise/pull/235). PR CI run [`51087093920`](https://github.com/mudzy992/help-desk-enterprise/actions/runs/51087093920) je **success**: Backend build + test (`157747493824`), PostgreSQL + Redis integration (`157747493820`, **22m12s**), container + supply chain (`157747493765`), frontend (`157747493972`), Docs guard (`157747493700`), E2E critical flows (`157754004270`, **10m02s**) i CI gate (`157765159527`) prošli su. E2E install wizard i pomoćni inventory/setup poslovi bili su `skipped`, ne passed; nisu acceptance uslov za ovaj paket.

Odvojeni Perf smoke run [`51087094091`](https://github.com/mudzy992/help-desk-enterprise/actions/runs/51087094091) je **success** (`k6 smoke` job `157747066066`, **8m04s**); query budget **2.692 prosjek / 50,726 zahtjeva / p95 8 / maksimum 60**, unutar praga **3.24**.

**Status:** `BA-health-02` je **zatvoreno (W9.2)** nakon dokumentovanog zelenog PR CI-ja. PR #235 je kasnije mergean u `master` kao `693e6dac` (uključujući W9.3); merge nije deployment dokaz. `BA-health-03` je zatvoreno (W9.3), a cadence-derived formula refactor je naknadno CI-verificiran u PR #236. `BA-health-04` je **zatvoreno (W9.4)** nakon CI `51188133934` i Perf `51188133890`; PR #236 je naknadno mergean kao `aa3197777e3b11a133bf7637715f470e0cfc8623`, a post-merge CI `51280585865` je prošao; deployment za taj paket nije potvrđen. `BA-health-05` je **zatvoreno (W9.5)** nakon zelenih PR CI/Perf runova `51292156480`/`51292156535`, mergea PR #237 kao `0a4ecff63c7945f50092c79856e60a3a9056df81` i post-merge CI `51297702772`, koji je potvrdio deploy gate i mapirani E2E; detalji su u §8 i [paketu 500](../implementation/500-w95-ba-health-05-setup-gate-exemption.md). Ostali nalazi Vala 9 ostaju nepromijenjeni.
## 21. W9.14 implementacija i acceptance — `BA-health-14` (2026-10-29)

**Status:** zatvoreno nakon final-head PR #248 CI-ja, stvarne PostgreSQL + Redis/Perf acceptancea, mergea i uspješnog post-merge master CI-ja. Post-merge PostgreSQL + Redis job `160038997124` skipped je po push-scopeu; stvarni integration dokaz je final-head PR job `160027851414`. Nema DB migracije ni potvrđenog produkcijskog deploymenta.

`HealthProbeTelemetry` vodi ograničene process-local probe result brojače, duration histogram, cache event agregate, operation gauges/counter i readiness transition brojače. Label dimenzije dolaze iz centralnog cardinality ugovora; histogram ima deset konačnih kumulativnih bucket-a i `+Inf`, `sum` i `count`. Checker procjenjuje **512/640** health-probe serija. Greške se mapiraju na zatvorene kategorije; timeout/cancellation logovi sadrže samo bounded probe ime, kategoriju i agregatne brojeve. Raw error objekti/poruke, URL-i, hostovi, tajne, heartbeat timestamp/vrijednosti i precizna starost se ne bilježe.

Cache hit/miss/in-flight/stale-success brojevi ostaju u lokalnom memorijskom agregatu; 60-sekundni prozor emituje zbir pri sljedećem cache događaju nakon isteka prozora, ne zaseban log za svaki hit. `in_flight` se smanjuje tek kad underlying operacija završi, a timeoutom napušten rad ostaje u `abandoned` stanju do settle-a. Readiness/lifecycle zapis nastaje samo pri promjeni zatvorenog status/lifecycle/reason tuple-a.

`/health/worker` zadržava W9.13 javni shape: `{ status: 'ok' }` ili HTTP 503 `{ status: 'fail', reason }`, sa zatvorenim kategorijama `heartbeat_missing`, `heartbeat_invalid`, `heartbeat_stale`, `redis_unavailable`. Telemetry kategorije (`missing`, `malformed`, `future`, `stale`, timeout/cancel i Redis failure) ostaju interne. Readiness response shape/statusi nisu promijenjeni.

### Lokalni dokaz

- Health + cardinality contract Jest: **10 suiteova / 82 testa passed**; **5 integration suiteova / 18 testova skipped** jer lokalni PostgreSQL/Redis acceptance stack nije dostupan.
- Worker CLI + ops-health: **17 suiteova / 196 testova passed**; **1 suite / 7 testova skipped**.
- `npm run build`, ciljani ESLint `--max-warnings=0`, `npm run metrics:cardinality:check` i `npm run metrics:cardinality:test` su prošli; cardinality testovi **3/3**.
- Pre-acceptance traceability: **700/700**, **495 zatvoreno / 205 otvoreno**, tests **24/24**; nakon zatvaranja W9.14, generisani plan/registar su **496 zatvoreno / 204 otvoreno**. Docs guard **32/8/10**, docs tests **9/9**; wiring **99 controllera / 642 rute**, wiring tests **18/18**.
- Faza 0: master baseline run `51746500559` je bio success na SHA `3f3ec3a00f2306f162ba3ce15b862af97e3da257`; to je pre-change baseline, ne W9.14 acceptance. U tom trenutku PR-ovi #246/#247 bili su mergeani, a W9.14 PR još nije postojao; njihovi CI runovi nisu pripisani ovom paketu. Implementacija je kasnije objavljena kroz PR #248.
- Red/green telemetry contract: privremeni test na arhiviranom pre-change SHA-u pao je očekivano jer `health-probe-telemetry` modul nije postojao; ista provjera na implementaciji prošla je **1/1**. Trajni regresijski testovi su u §21 i [paketu 509](../implementation/509-w914-ba-health-14-probe-telemetry.md).
- Puni in-band Jest i grupisani `npm run test:wiring` dispatch lokalno su udarili V8 heap OOM; kvar je klasifikovan kao lokalni memory/environment limit. Nakon toga je svih **1.389/1.389** Jest putanja izvršeno tačno jednom kroz 16 serijskih shardova: **1.225 suiteova / 8.009 testova passed**, **164 suitea / 569 testova skipped**. Svih pet `test:wiring` ciljnih suiteova passed u toj pokrivenosti. Lokalni real-service skipovi i OOM pokušaji nisu acceptance; real-service acceptance potvrđen je zasebnim final-head PR CI jobom navedenim u završnom closeoutu ispod.

Lokalni DB/Redis skipovi nisu acceptance dokaz. W9.14 je zatvoren nakon PR #248 final-head CI `51764679396` (stvarni PostgreSQL + Redis job `160027851414`, E2E critical flows `160030320118`, CI gate `160038382807`), Perf/k6 `51764679406`, merge commit `084d1065910cb876f129eaf246886b160120c145` i uspješnog post-merge master CI `51768141535` (E2E `160041892882`, CI gate `160046834836`). Post-merge PostgreSQL + Redis job `160038997124` skipped je po push-scope pravilima; integration acceptance je PR job `160027851414`. Nema potvrđenog produkcijskog deploymenta.
