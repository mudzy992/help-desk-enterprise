# Backend audit 44 — cross-cutting infrastruktura

**Status:** audit završen  
**Datum:** 2026-10-23  
**Rizik jedinice:** kritičan  
**Baseline ocjena:** **3,20/10**  
**Nalazi:** 8 P1, 17 P2, 7 P3

## 1. Executive summary

Ova jedinica pokriva infrastrukturu koju dijele svi backend moduli: `src/common`, API/worker bootstrap i root wiring, Prisma/PostgreSQL, Redis/BullMQ, globalne HTTP granice, request context/error handling, scheduled jobs, CLI/seed, migracije i container/deploy ugovor. Inventar obuhvata 52 produkcijska common fajla, 27 common specova i 2.509 produkcijskih LOC, 76 migracijskih direktorija i 16 produkcijskih CLI skripti.

Baseline je **3,20/10**. Pozitivne osnove postoje: eksplicitni DB pool/statement timeouti, request ID/ALS, uniformni error envelope, CORS allowlist, Helmet, 512 KiB JSON limit, strict global validation, bounded in-process cache, idempotent BullMQ scheduler ID-evi, shutdown hookovi i više direktnih unit testova. Ipak production sigurnosni i operativni ugovor nije enterprise zatvoren.

Container radi kao root, build nije reproduktivan (`npm ci || npm install`), finalni image nasljeđuje kompletan builder `node_modules` sa dev alatima i koristi mutable base tagove. Ista `DATABASE_URL` vjerovatno služi i aplikaciji i `prisma migrate deploy`, pa runtime proces dobija migration/DDL privilegije. Svaka API replika prije starta pokreće migracije, bez zasebnog release joba, rollout preflighta, backup/restore gatea ili dokumentovanog rollback ugovora.

Redis nema TLS konfiguraciju niti connection URL/CA contract; DB primjer također ne zahtijeva TLS. Principal authorization cache vjeruje Redis payloadu do 60 sekundi i grešku invalidacije namjerno guta, pa deaktivacija ili oduzimanje prava može ostati aktivno nakon uspješne DB mutacije. Scheduler registration guta Redis greške i worker se svejedno objavljuje kao “started”; proces može biti živ, a nijedan periodični posao registrovan.

Worker nema startup readiness server, drain stanje, shutdown deadline ni fatal fallback. API health ne dokazuje schema kompatibilnost, write sposobnost ili queue flow. CLI procesi koriste direktnu privilegovanu DB konekciju bez jedinstvenog environment/target guarda; demo seed piše podatke po defaultu, a `--remove` hard-deletea bez potvrde, razloga ili audit zapisa.

Direktni presjek izvršio je 31 suite: **25 suiteova je prošlo, 6 je compile-blokirano; svih 77 izvršenih testova je zeleno**. Blokade su prvenstveno posljedica odsutnog generated Prisma clienta/enuma; dva compile errora dodatno pokazuju da `PrismaService` bez generisanog base tipa nema delegate shape. `npm audit --omit=dev` prijavljuje 4 moderate ranjivosti (`exceljs`, `ldapts` i tranzitivni `uuid`/`ip-address`). Popravke nisu implementirane.

## 2. Scope i inventar

- `backend/src/common/**`: 52 produkcijska TS fajla, 27 specova, 2.509 LOC;
- `main.ts`, `app.module.ts`, API bootstrap i globalni middleware/pipe/filter/interceptor wiring;
- `worker.ts`, `worker.module.ts`, create/start/shutdown worker lifecycle;
- Prisma service, custom `pg.Pool`, instrumentation i multi-file schema;
- 76 Prisma migration direktorija;
- Redis module/client, BullMQ root konfiguracija, pub/sub i cache;
- CORS, Helmet, proxy, body/raw-body i validation granice;
- request ID, AsyncLocalStorage, error envelope, request log i metrics;
- 16 produkcijskih CLI skripti i database seed;
- Dockerfile, Compose, npm dependency/build i runtime granice.

## 3. API bootstrap i globalni HTTP ugovor

`main.ts` koristi JSON limit 512 KiB, optional `TRUST_PROXY`, Helmet, allowlist CORS, global validation, request-ID middleware, request/query metrike i event-loop monitor. Nakon W1.18, raw body se zadržava samo za potpisani Teams webhook; ostali JSON requesti zadržavaju parsirani body bez raw buffer reference. Validation pipe koristi transform/whitelist/forbid režim i error mapping ne vraća stack klijentu.

Nedostaci:

- `TRUST_PROXY` je permissive numeric/string konfiguracija bez startup validacije očekivane proxy topologije; pogrešna vrijednost utiče na IP-based kontrole i secure-cookie semantiku;
- W1.18 je zatvorio raw-body retention nalaz; samo signed Teams webhook zadržava sirove bajtove, ostali JSON zahtjevi ne;
- request ID prihvata proizvoljan nonempty client string bez max dužine, charseta ili regeneracije na vanjskom trust boundaryju; može povećati log/metric payload i unijeti kontrolne znakove;
- `enableShutdownHooks()` se poziva dvaput;
- nema globalnog HTTP rate-limitera; Teams inbound koristi process-local mapu koja se resetuje po replici/restartu i lako se zaobilazi horizontalnim skaliranjem;
- **Baseline 2026-10-23:** globalni exception filter dolazio je iz `ObservabilityModule`, read-only interceptor iz `AuthorizationModule`, a setup guard iz `InstallModule`; vlasništvo je zavisilo od feature import grafa i nije postojala provjera centralnog redoslijeda. `W1.14` zatvara taj wiring nalaz zasebnim `GlobalHttpPolicyModule` manifestom i negativnim AST/DI testovima.

Privacy notice je namjerno javna, a Teams inbound ima vlastiti JWT/HMAC ugovor; odsustvo session guarda na ta dva controllera nije samo po sebi nalaz. Route/root manifest je dodat kroz safety-net paket 0.4, ali samo popis ruta i root importa nije dokaz vlasništva globalnih providera niti njihovog redoslijeda; taj zasebni dokaz je dio W1.14. Manifest i dalje ne tvrdi da je svaka semantička auth/scoping odluka ispravna.

## 4. Environment i startup validacija

Konfiguracija se čita disperzovano direktno iz `process.env`. Pojedini loaderi validiraju vlastite brojeve, ali nema jedinstvene typed startup sheme koja prije bindanja porta provjerava:

- required secrets, minimalnu entropiju i međusobnu konzistentnost current/previous ključeva;
- produkcijski CORS, proxy, cookie i public URL contract;
- DB/Redis TLS/auth zahtjeve;
- pool vrijednosti naspram broja API/worker replika i DB connection limita;
- BullMQ prefix/queue namespace po environmentu;
- storage path writeability/persistence;
- zabranjene development/E2E vrijednosti u produkciji.

Neki invalidni optional parametri tiho padaju na default. To je pogodno za lokalni razvoj, ali production typo ne smije mijenjati sigurnosnu ili kapacitetnu politiku bez fatalne startup greške.

## 5. Prisma client, pool i transakcijske granice

`PrismaService` pravi custom `pg.Pool` sa eksplicitnim max/min, connection timeoutom, idle timeoutom i `statement_timeout`. Instrumented pool mjeri query count/latency i saturation error mapira u kontrolisan HTTP odgovor. Ovo je kvalitetnija osnova od implicitnog default poola.

Rizici:

- `DATABASE_URL` je jedini credential. Compose istim environmentom prvo izvršava `prisma migrate deploy`, zatim starta API; nema dokaza o posebnom migration owneru i restricted runtime role. Kompromitovani API zato može imati DDL/drop/tamper privilegije, uključujući audit podatke;
- pool limit je per-process. Nema globalnog budžeta `replicas × API pool + workers × pool + CLI/migrate`, niti deployment admission provjere prema Postgres `max_connections`;
- query instrumentation je ranije omotao samo `pool.query`, pa nije vidio `PoolClient.query` na interactive transakcijama i `db_queries_per_request` je bio lower bound. **Instrumentacijski gap je zatvoren u W1.13** ([486](../implementation/486-w113-ba-xcut-11-database-timeout-instrumentation.md)): hook na `Pool` `connect` event omota svaki client jednom; obični pool upit i dedicated transaction client broje se na istoj granici, bez duplikata. DB-side slow-query/lock-age korelacija ostaje odvojeni observability scope;
- statement timeout sam ne ograničava čekanje na lock niti idle transaction; W1.2 zato postavlja `statement_timeout`, `lock_timeout` i `idle_in_transaction_session_timeout` pri svakom connection startupu. **W1.13 ih dokazuje na Prisma interactive transaction clientu** i potvrđuje stvarni statement cancel (SQLSTATE `57014`) i lock timeout (`55P03`); nije uveden blanket wall-clock timeout za svaki `$transaction`;
- repository-wide transaction invariant ne postoji: mnogi moduli mogu odvojiti business mutation, audit/change-log/outbox i cache invalidaciju;
- readiness `SELECT 1` ne dokazuje da je očekivana schema verzija primijenjena ni da runtime role može izvršiti reprezentativni read/write.

## 6. Migracije, rollout i rollback

Postoje 76 timestampovanih migracija i multi-file Prisma schema. Nekoliko većih indeksa koristi `CONCURRENTLY`, što pokazuje svijest o online migracijama. Međutim disciplina nije standardizovana:

- migracije se izvršavaju pri startu svake API replike; rollout može imati više konkurentnih migratora i aplikacijske replike različitih verzija;
- nema zasebnog release/migration joba sa advisory ownershipom, timeoutom, status dokazom i blokadom app rollouta;
- nema expand/backfill/contract policyja ni CI lintera za `DROP`, `SET NOT NULL`, enum promjene, nekonkurentne unique indekse i DML delete;
- migracije sadrže hard delete i destruktivne transformacije (`DELETE`, `DROP COLUMN`, recovery-code brisanje), bez obaveznog row-count manifesta, exporta ili operator approvala;
- više migracija ima datume mjesecima u budućnosti u odnosu na audit datum, sve do 2027-10; timestamp više nije pouzdan deployment redoslijed/porijeklo;
- komentari za rollback postoje samo sporadično; Prisma nema automatski down migration, a nema rehearsal dokaza da backup restore ispunjava RPO/RTO;
- nema schema sentinel/version compatibility checka u readinessu;
- `CREATE EXTENSION` i DDL impliciraju elevated privilegije koje runtime role ne treba imati.

## 7. Redis, BullMQ i cache semantika

Redis client koristi lazy connect i kontrolisani close. API cache/pubsub je uglavnom fail-open prema DB, dok BullMQ opravdano koristi `maxRetriesPerRequest: null`. Scheduler ID i `upsertJobScheduler` sprečavaju duplikat rasporeda između worker replika.

Kritični gapovi:

- common konfiguracija izlaže host/port/password/db, ali ne TLS, CA, server name ili `rediss://`; credentials i cache/session-like podaci mogu ići plaintext mrežom;
- nema obaveznog environment/tenant key prefixa za common authz ključeve; dijeljeni Redis DB između staging/production deploymenta može kolidirati;
- reconnect/backoff/offline queue/circuit-breaker i maksimalno vrijeme startup pokušaja nisu kompletan eksplicitni ugovor;
- `registerRepeatableJob` hvata svaku grešku i samo loguje warning. Worker zatim loguje “started”, iako raspored možda nije instaliran; nema retry/reconcile loopa ni readiness degradacije;
- authz cache payload se smatra autoritativnim do TTL-a bez DB version provjere. Ako mutacija uspije, a Redis invalidacija zakaže ili caller zaboravi invalidaciju, ukinuta prava/deaktivacija ostaju upotrebljivi do 60 sekundi;
- invalidation i cache read/write greške su namjerno potpuno swallowed, bez sigurnosne metrike/alarma;
- in-process admin realtime hub ne prelazi granice replike; admin promjena na replici A nije emitovana websocket klijentima na replici B. **Zatvoreno u W1.12** ([`485`](../implementation/485-w112-ba-xcut-16-admin-realtime-cross-instance.md)): `AdminConfigRealtimeHub` je bio `Set` listenera u jednom procesu, pa je `hub.publish` emitovao samo lokalno — Socket.IO Redis adapter je prenosio sobe, ali do njega poruka nikad nije stigla. Novi most (`admin-config-realtime.bridge.ts`) ide kroz Redis Pub/Sub po ugovoru `W3.25`/`W3.69`: broker je **brz put, ne istina** (commitovani red ostaje autoritativan), `originId` filter sprečava dupli emit na instanci koja je promjenu napravila, nepoznat domain/akcija se **odbija** a ne nagađa, publish je fail-open. Poruka nosi samo `who/domain/action/when` — nema vrijednosti konfiguracije. Dokaz: unit 10 + cross-instance integracioni (dvije Socket.IO instance + pravi Redis adapter i pub/sub) 3, izmjereno **278 ms** od instance A do socketa na instanci B.

## 8. Worker wiring, jobs i shutdown

API i worker imaju odvojene root module, što je dobro za procesnu izolaciju. Scheduled jobs koriste idempotent scheduler ID-eve, a worker close poziva Nest lifecycle i zatvara providere.

Nedostaje production lifecycle ugovor:

- worker nema HTTP readiness/liveness endpoint; vanjski orchestrator ne može razlikovati process alive od svih queue/scheduler konekcija spremnih;
- startup ne čeka dokaz da su obavezni scheduler-i registrovani; partial Redis failure završava zelenim startup logom;
- nema globalnog “draining” stanja koje prestaje uzimati nove poslove prije gašenja;
- shutdown nema deadline/watchdog. Ako `application.close()` visi, SIGTERM nikad ne završava; drugi signal se ignoriše zbog `isShuttingDown`;
- nakon closea se poziva `process.exit(0)`, što može presjeći kasne log/telemetry flush operacije;
- nema shutdown outcome metrika ni evidencije unfinished/stalled poslova;
- wiring test je compile-blokiran bez generated Prisma clienta, pa audit nije dobio izvršni dokaz da API ne registruje jobove i worker ih registruje tačno jednom.

## 9. Logging, error mapping i observability

Request ID se prenosi kroz AsyncLocalStorage, vraća klijentu i ulazi u error envelope. Recent request buffer je bounded. DB query counter, request duration i event-loop delay daju korisnu osnovu.

Cross-cutting nedostaci:

- nema centralnog structured logger/redaction processor ugovora; više CLI/module mjesta koristi interpolation i `console.*`;
- exception reason/message iz dependency greške ulazi u warning log na više mjesta bez standardnog sanitizer-a;
- request-ID trust boundary nije ograničen;
- metric label/cardinality budžet i CI test nisu centralno definisani; route normalization zavisi od framework trenutka kada je metrika emitovana;
- query instrumentation ranije ne obuhvatala interactive transaction clients; **W1.13** sada broji svaki `PoolClient.query` uz request ID (vidi [486](../implementation/486-w113-ba-xcut-11-database-timeout-instrumentation.md)). DB span za distributed trace nije uveden i ostaje odvojeni observability nalaz;
- nema OpenTelemetry trace konteksta kroz API → BullMQ → worker;
- recent in-memory request log nestaje restartom i razlikuje se po replici; nije audit niti centralni incident log.

### Implementacijski dodatak — W1.6, 2026-11-24

`BA-xcut-18` je zatvoren u [`338-w16-request-id-input-policy.md`](../implementation/338-w16-request-id-input-policy.md): `x-request-id` ima **trust policy** na jednom ulazu (`read-request-id-header.ts`) — najviše **128** znakova, charset `A-Za-z0-9._:-`, trim — a vrijednost koja ne prolazi se **zamjenjuje generisanim UUID-om**, ne odbija i ne skraćuje (skraćivanje bi spojilo dva zahtjeva pod isti id). Politika se primjenjuje i u `runWithRequestId`, pa AsyncLocalStorage ne može držati neispravan id ni kad ga zove worker ili skripta bez HTTP-a. Uklonjen je privatni raw čitač u `RequestMetricsMiddleware` (warn linija i DB query trace ključevi više ne primaju sirov header), a `prepareAuditEntry` odbija neispravan `requestId` u **hash-bound** koloni (`null` umjesto sirove vrijednosti). Posljedica je i da klijentski string sa kontrolnim znakom više ne dolazi do `response.setHeader` (ranije je bacalo 500).

Granica: sadržaj log poruka (redaction, exception sanitizer) ostaje `BA-xcut-20` (W1.7); recent request buffer ostaje in-memory po replici.

### Implementacijski dodatak — W1.7, 2026-11-24

`BA-xcut-20` je zatvoren u [`339-w17-log-redaction-exception-contract.md`](../implementation/339-w17-log-redaction-exception-contract.md): redakcija je **centralna** — `RequestContextLogger` ima jedan emit put kroz koji prolaze sve poruke i svi argumenti prije kontejnerskog sinka i prije in-memory bafera, pa pozivalac ne može zaobići redakciju ni interpolacijom sirove greške. Rediguje se samo prepoznatljivo (ključevi tipa `password`/`token`/`cookie`, `Bearer`/`Basic`, kredencijali u URL-u uz očuvano korisničko ime, JWT, vendor ključevi), kontrolni znakovi se uklanjaju (osim `\n`/`\t`), a poruka je ograničena na 2.000 znakova (stack 4.000) uz marker skraćivanja. Exception ugovor (`describeException`, `formatExceptionStackForLog`) prima bilo šta što se može baciti i vraća jednu liniju `Name: message code=<dependency code>`, pa je nestalo osam mjesta koja su pisala sirov `.stack`. Ne-string argument više ne ide kroz `util.inspect`. Pravilo je izvršno: `log-contract.spec.ts` skenira `src/` i pada na `console.*` van `src/cli/**`, na `.stack` van sanitizera i na direktan stream write.

Granica: metric cardinality i OpenTelemetry propagacija ostaju odvojeni nalazi iz §9; migracija 90 mjesta koja interpoliraju `error.message` na `describeException` nije dio paketa (centralna redakcija ih pokriva danas).

## 10. Docker, build i runtime hardening

Backend Dockerfile kompajlira multi-stage image, ali finalni stage nije production-hardened:

- nema `USER`; Node i migration komanda rade kao root;
- finalni image kopira kompletan builder `node_modules` (~590 MiB u trenutnom worktreeu), uključujući devDependencies i build/CLI alatni attack surface;
- `npm ci --include=dev || npm install --include=dev` pretvara lock-integrity grešku u nereproduktivni registry resolve umjesto fatalnog builda;
- `node:22-alpine` nije pinovan digestom; runtime se može promijeniti bez source izmjene;
- nema OCI provenance/SBOM/signing policyja ni image vulnerability gatea vidljivog u deploy ugovoru;
- nema read-only root filesystem, dropped capabilities, `no-new-privileges`, seccomp ili tmpfs contracta;
- upload/storage persistence i permissions nisu image-level preflightovani;
- API container u runtime commandu zadržava Prisma CLI jer sam migrira bazu.

Production dependency audit prijavljuje 4 moderate advisories: direktni `exceljs` i `ldapts`, te tranzitivni `uuid` i `ip-address`. Nema high/critical rezultata u ovom lokalnom snapshotu, ali moderate ReDoS/bounds rizik ostaje otvoren.

### Implementacijski dodatak — W1.1, 2026-10-24

Izvorno stanje iznad ostaje audit trag, ali je izvršno korigovano u paketu W1.1: strict `npm ci`, digest-pinned Alpine stageovi, production-only dependency sloj, uklonjen npm/build toolchain, CycloneDX SBOM, puni Grype inventar, actionable high/critical gate i GitHub/Sigstore provenance prošli su u CI runu [`40073544355`](https://github.com/mudzy992/help-desk-enterprise/actions/runs/40073544355). Production npm audit sada vraća nula ranjivosti. Detalji i granice dokaza su u [`../implementation/01-production-safety-perimeter.md`](../implementation/01-production-safety-perimeter.md).

### Implementacijski dodatak — W1.2, 2026-10-24

DB/migration granica je izvršno korigovana u CI runu [`40075479663`](https://github.com/mudzy992/help-desk-enterprise/actions/runs/40075479663): odvojeni migrator/runtime roleovi, DDL-denial dokaz, single-owner advisory-lock release migrator, production TLS/timeout contract, globalni connection budget, schema sentinel i disposable backup/restore RPO/RTO drill prolaze na stvarnom PostgreSQL-u 17. **U trenutku W1.2** `BA-xcut-11`, `BA-xcut-12` i `BA-xcut-13` su i dalje bili djelimično otvoreni prema tadašnjoj granici iz [`../implementation/01-production-safety-perimeter.md`](../implementation/01-production-safety-perimeter.md); kasniji status `BA-xcut-11` je zatvoren u W1.13 ([486](../implementation/486-w113-ba-xcut-11-database-timeout-instrumentation.md)).

### Implementacijski dodatak — W1.3, 2026-10-24

Redis/secret granica je izvršno korigovana u CI runu [`40087131166`](https://github.com/mudzy992/help-desk-enterprise/actions/runs/40087131166): production startup odbija plaintext Redis, nedostajuću CA/auth/namespace konfiguraciju i implicitne purpose-secret fallbacke; ioredis i BullMQ koriste isti `rejectUnauthorized`/CA/servername ugovor. Stvarni Redis 7 TLS test dokazuje uspješan verified handshake, fail-closed pogrešan CA i hostname te izolovane staging/production ključeve. API i worker dijele centralni validator, a Redis dependency logovi više ne prenose raw error message. `BA-xcut-03`, `BA-xcut-09` i `BA-xcut-30` su zatvoreni. `BA-xcut-15` ostaje otvoren samo za reconnect/offline-queue/circuit-breaker dio; namespace dio je završen. **W1.11 taj dio zatvara** u [`484`](../implementation/484-w111-ba-xcut-15-redis-reconnect-contract.md): klijent sada ima izmjerenu politiku umjesto ioredis defaulta — `GET` na palom Redisu je odbijen nakon **10 538 ms** sa defaultima, a **256 ms** sa `maxRetriesPerRequest: 1`; `commandTimeout: 1500` je zaledje za zaglavljenu vezu, reconnect je `250 ms × 2^n` do **5 s** i nikad `null`, `enableOfflineQueue` **ostaje uključen** jer bi isključen odbio prvu komandu zdravog procesa (izmjereno: 2 ms, status `connecting`). `RedisCircuitBreaker` je spojen na authz keš (otvoren prekidac = „predji na PostgreSQL", nikad „odbij zahtjev").

### Implementacijski dodatak — W1.4, 2026-10-24

Worker lifecycle je izvršno korigovan u CI runu [`40094120401`](https://github.com/mudzy992/help-desk-enterprise/actions/runs/40094120401): svaki schedule je fatalan pri inicijalnoj registraciji, kompletan scheduler skup se idempotentno reconcila pri bootstrapu i svakih pet minuta, a neuspjeh reconcilea postavlja readiness u `degraded`. Startup ima deadline od 45 sekundi; health traži svjež heartbeat i lifecycle `ready`; shutdown prvo objavljuje `draining`, zatvara BullMQ/Nest uz 30-sekundni deadline, flushuje telemetry sinkove, a drugi signal ili deadline završava forced exitom. Stvarni Redis/BullMQ CI test prisilno napušta aktivni job i dokazuje stalled retry/recovery. `BA-xcut-06` i `BA-xcut-17` su zatvoreni.

## 11. CLI, seed i operativni blast radius

Pozitivno je što nekoliko CLI-ja ima dry-run, explicit `--apply`, reason i audit zapis. Secret helper ne ispisuje secret osim namjenske `pins` komande uz upozorenje. Ipak ne postoji jedinstveni CLI safety framework.

- svi CLI-ji uzimaju direktni `DATABASE_URL`; nema obaveznog `--environment`, target fingerprinta, production allow flag-a, operator identityja ili step-up potvrde;
- `assets-seed-demo` po defaultu piše demo podatke u target bazu; `--remove` hard-deletea više tabela bez typed confirmation/reason/audit entryja;
- seed i pojedini maintenance tokovi rade izvan Nest config/validation i mimo zajedničkog DB pool/timeout/instrumentation ugovora;
- batch operacije nemaju svugdje resumability/checkpoint, statement/transaction budžet i before/after manifest;
- OS-level pristup containeru praktično postaje aplikacijski super-admin/DB operator, a izvršni image sadrži sve CLI-je;
- nema centralnog append-only operator audit traila koji bilježi command, target, actor, reason, counts i završni hash;
- `ensure-e2e-actors` može mijenjati password/MFA stanje i ima override za policy; production zabrana zavisi od allowliste i operator discipline, ne deployment-level exclusiona.

### Implementacijski dodatak — W1.5, 2026-11-24

`BA-xcut-08` je zatvoren u [`337-w15-cli-target-guard-operator-audit.md`](../implementation/337-w15-cli-target-guard-operator-audit.md): `assets-seed-demo` je od write-by-default postao **dry-run-by-default**, a write traži deklarisano okruženje, `--reason`, administrativnog operatora, otkucanu potvrdu sa target fingerprintom (i `--allow-production` za produkciju). `--remove` je režim `--apply` i ne može preskočiti te guardove. Svaki apply ostavlja `cli.command.executed` u audit lancu (globalna particija): `started` prije prvog write-a, `completed` sa brojevima — kod `--remove` u **istoj transakciji** kao delete-i. Uklanjanje briše u redoslijedu zavisnosti (demo-graf pa imovina pa lokacije) i zadržava ono što referencira tiket, prenosnica, problem ili promjena — kao i licence dodijeljene ljudima — i to prijavljuje, umjesto da FK obori cijelu komandu.

Granica: W1.15 je isporučio CLI guard i njegovu primjenu na jednu komandu; zajednički framework, target fingerprint, checkpoint/budžet, transaction safety i `ensure-e2e-actors` production boundary zatvoreni su naknadno u W1.17 (`BA-xcut-25`, [490](../implementation/490-w117-ba-xcut-25-cli-safety-framework.md)). Seed client kroz common pool/metrics ostaje `BA-xcut-32` (W1.21).

### Implementacijski dodatak — W1.8, 2026-10-29

`BA-xcut-13` je zatvoren u [`481-w18-ba-xcut-13-migration-lifecycle.md`](../implementation/481-w18-ba-xcut-13-migration-lifecycle.md). Destruktivni approval manifest iz `W1.2` ostaje, a iznad njega sada stoji **fazni linter** (`backend/scripts/migration-lifecycle.mjs`): komentari i string literali se uklanjaju prije pravila (stari regex je čitao `-- DROP COLUMN` kao izvršni SQL i tako lažno prijavljivao četiri migracije), `ALTER TABLE` se čita **po klauzulama**, `SET NOT NULL` bez prethodnog upisa u tabelu je nalaz, contract SQL traži hashovano odobrenje, a fajl koji u jednom prolazu radi više faza traži **izuzetak sa tačnim SHA-256**. Na korpusu od 154 migracije: 1175 expand / 74 backfill / 27 contract, 11 miješanih faza (sve izuzete i obrazložene), 0 `set-not-null-bez-backfill`; tri istorijske contract migracije dobile su odobrenje sa obrazloženjem umjesto da ostanu nevidljive. CI korak `db:migration-lifecycle:check` + `…:test` (15 testova, uključujući negativni dokaz na stvarnom korpusu). Granica: linter je statički i ne dokazuje da je backfill pokrio sve redove niti mjeri lock trajanje — to ostaje real-PostgreSQL replay u istom jobu.

### Implementacijski dodatak — W1.9, 2026-10-29

`BA-xcut-14` je zatvoren u [`482-w19-ba-xcut-14-migration-timeline.md`](../implementation/482-w19-ba-xcut-14-migration-timeline.md). Mjerenje na korpusu je gore od auditne tvrdnje: **105 od 154** migracija ima prefiks u budućnosti, ali ne „do 2027-10" nego do **`20280117120000`**; uz to **dvije** imaju nevažeće vrijeme (`20271130240000`, `20271130250000` — 24:00 i 25:00 ne postoje) i **dva para** dijele prefiks (`20260910200000`, `20260911210000`), pa redoslijed među njima odlučuje engleska riječ u imenu. Gate `migration-timestamps.mjs` zamrzava **istoriju** (prefiks vezan za opis migracije, promjena je `prefixChanged`), **ograničava budućnost** (nova migracija ne smije biti buduća; broj budućih ne smije porasti) i drži **`ops/migrations/order.json`** kao tačan Prisma redoslijed, pa je svaki reorder vidljiv u diffu. Četiri istorijska defekta su **prihvaćena po imenu i kodu**, sa razlogom — preimenovanje primijenjene migracije bi promijenilo `_prisma_migrations` na svakoj bazi i učinilo je „neizvršenom". Veza sa sentinelom je dio testa: `expectedSchemaMigration` mora biti **zadnja** migracija po leksikografskom redu (danas 153 sortiraju prije nje), jer bi migracija sa prefiksom ≤ danas sletjela **ispred** pina i prošla readiness neprimijećena. CI korak `db:migration-timeline:check` + `…:test` (11 testova, uključujući negativni dokaz na korpusu).

### Implementacijski dodatak — W1.10, 2026-10-29

`BA-xcut-12` je zatvoren u [`483-w110-ba-xcut-12-readiness-write-queue.md`](../implementation/483-w110-ba-xcut-12-readiness-write-queue.md). Nalaz je imao tri tvrdnje i jedna je u međuvremenu postala netačna: **schema kompatibilnost je već dokazana** (`W1.2`, `schemaCompatibilityQuery`), pa je ovaj paket nije prepisao nego ju je izvukao u vlastiti `schema` check. Dodate su dvije provjere koje su stvarno falile: **`databaseWrite`** (INSERT u `AppSetting`, čitanje nazad, **rollback** — runtime role ima DML a ne DDL, pa probe ne smije tražiti DDL) i **`queue`** (`add` + `getJob` + `remove` na stvarnom `integration` redu; `PING` prolazi i na Redisu koji odbija `+set`, read-only replika i `maxmemory` + `noeviction`). Readiness sada ima **dvije klase**: fatalno (`database`, `schema`, `redis`, `auditAnchor`, `websocketAdapter` → 503) i **degradirano** (`databaseWrite`, `queue` → 200 uz `status: degraded` i zatvoren `degradedReasons: database_write|queue_write`). Degradirano ostaje u rotaciji jer bi 503 zbog pokvarenog reda pretvorio „red je pao" u potpuni prekid, protivno fail-open ugovoru instalacije; prijavljivanje `ok` bi skrivalo stvarni kvar. Dokaz: `health-probes` 12/12, `health-write-probes` 9/9, `deployed-revision` 2/2, `app.module` 2/2 (DI sa `@Optional` queue), plus real-PostgreSQL suite koja dokazuje da probe **ne ostavlja red** i da `READ ONLY` transakcija pada.

## 12. Test rezultat i granice dokaza

Pokrenuto je 27 common specova i 4 root/lifecycle/wiring speca:

```text
Test Suites: 25 passed, 6 failed to compile, 31 total
Tests:       77 passed, 77 total
```

Compile-blokirani su principal context, secret rotation, admin realtime, app module, worker module i scheduled-jobs wiring. Primarni uzrok je odsutan `src/generated/prisma/client`/`enums`; lokalni `db:generate` nije moguć bez pristupa Prisma binary hostu. `PrismaService` delegate compile greške su ista generisana-type granica, dok secret CLI pokazuje i transactional-client type mismatch u ovom stanju.

Nisu izvršeni realni Postgres/Redis integration testovi, migration rehearsal, multi-replica scheduler test, graceful termination test pod aktivnim poslom, container non-root test, TLS handshake test ni restore drill. Zato zelenih 77 testova nije production readiness dokaz.

### Implementacijski status Vala 2 / W2.2 (2026-10-24)

`BA-xcut-05` je zatvoren na SHA `10e8fd6ea1c328d647b6f2bc77960567f8bc8af5`, CI `40119814862`. Cached principal se prihvata samo poslije indexed PostgreSQL authority provjere verzije, active statusa i password-change stanja. Real-PostgreSQL multi-replica test dokazuje da commitovana deaktivacija važi na narednom zahtjevu i kada Redis invalidacija nije izvršena.

## 13. Registar nalaza

| ID | Prioritet | Nalaz | Status |
|---|---|---|---|
| BA-xcut-01 | P1 | Runtime container nema `USER` i radi kao root | zatvoreno |
| BA-xcut-02 | P1 | Isti DB credential pokreće migracije i aplikaciju; nema runtime/migration privilege separation |zatvoreno |
| BA-xcut-03 | P1 | Redis TLS/CA contract ne postoji, a DB TLS nije production-obavezan | zatvoreno |
| BA-xcut-04 | P1 | Build fallback `npm ci \|\| npm install`, mutable images i devDependencies u runtimeu ruše reproducibility/supply-chain granicu |zatvoreno |
| BA-xcut-05 | P1 | Authz cache može služiti ukinuta prava/deaktiviranog usera do TTL-a nakon invalidation failure/omissiona | zatvoreno |
| BA-xcut-06 | P1 | Scheduler registration fail-open označava worker started bez obaveznih rasporeda | zatvoreno |
| BA-xcut-07 | P1 | Migracije na startu svake API replike bez release gatea, compatibility/backup/rollback ugovora |zatvoreno |
| BA-xcut-08 | P1 | Destruktivni/demo CLI ima write-by-default i hard-delete bez production target guarda, potvrde i audita | zatvoreno |
| BA-xcut-09 | P2 | Nema jedinstvene typed/fatal production env validacije | zatvoreno |
| BA-xcut-10 | P2 | Pool nema deployment-wide connection budget ni admission check |zatvoreno |
| BA-xcut-11 | P2 | DB timeout/instrumentation ne pokriva kompletno lock/transaction/dedicated-client ponašanje | zatvoreno (W1.13, [486](../implementation/486-w113-ba-xcut-11-database-timeout-instrumentation.md)) |
| BA-xcut-12 | P2 | Readiness ne dokazuje schema kompatibilnost, write capability ni queue flow | zatvoreno (W1.10, [483](../implementation/483-w110-ba-xcut-12-readiness-write-queue.md)) |
| BA-xcut-13 | P2 | Migracije nemaju expand/backfill/contract linter i destruction approval manifest | zatvoreno (W1.8, [481](../implementation/481-w18-ba-xcut-13-migration-lifecycle.md)) |
| BA-xcut-14 | P2 | Budući migration timestampi do 2027-10 ruše pouzdanu chronology disciplinu | zatvoreno (W1.9, [482](../implementation/482-w19-ba-xcut-14-migration-timeline.md)) |
| BA-xcut-15 | P2 | Redis reconnect/offline queue/circuit-breaker i namespace contract nisu potpuni | zatvoreno (W1.11, [484](../implementation/484-w111-ba-xcut-15-redis-reconnect-contract.md)) |
| BA-xcut-16 | P2 | Admin realtime je process-local i gubi cross-replica događaje | zatvoreno (W1.12, [485](../implementation/485-w112-ba-xcut-16-admin-realtime-cross-instance.md)) |
| BA-xcut-17 | P2 | Worker nema readiness/drain/deadline/forced shutdown i telemetry flush ugovor | zatvoreno |
| BA-xcut-18 | P2 | Request ID je neograničen untrusted input u logovima/envelopeu | zatvoreno (W1.6, [338](../implementation/338-w16-request-id-input-policy.md)) |
| BA-xcut-19 | P2 | Globalni guard/filter/interceptor wiring zavisi od feature modula bez centralnog manifest testa | zatvoreno (W1.14, [487](../implementation/487-w114-ba-xcut-19-central-global-http-policy.md)) |
| BA-xcut-20 | P2 | Nema centralnog structured log redaction i exception sanitizer ugovora | zatvoreno (W1.7, [339](../implementation/339-w17-log-redaction-exception-contract.md)) |
| BA-xcut-21 | P2 | Metric cardinality i distributed trace propagation nisu dokazani | zatvoreno (W1.15, [488](../implementation/488-w115-ba-xcut-21-metric-cardinality-and-trace-propagation.md), PR [#209](https://github.com/mudzy992/help-desk-enterprise/pull/209) merged at [`3703c31`](https://github.com/mudzy992/help-desk-enterprise/commit/3703c31ca600a7e2a321f134a7ed2383f641d784); CI [`49493830184`](https://github.com/mudzy992/help-desk-enterprise/actions/runs/49493830184)) |
| BA-xcut-22 | P2 | Nema globalnog/distribuiranog inbound rate limit ugovora | zatvoreno (W1.16, PR #211 merged at `953b219`; post-review PR #223) |
| BA-xcut-23 | P2 | Runtime image nema read-only FS/capability/no-new-privileges hardening ni storage permission preflight | zatvoreno |
| BA-xcut-24 | P2 | Production dependency audit ima 4 moderate advisories |zatvoreno |
| BA-xcut-25 | P2 | CLI-ji nemaju zajednički target fingerprint/operator audit/transaction safety framework | zatvoreno (W1.17, PR #212 merged at `1ceace3`; mapped E2E passed in run `49803689771`) |
| BA-xcut-26 | P3 | Raw body se kopira za svaki JSON request umjesto samo potpisanih webhook ruta | zatvoreno (W1.18, PR #224 merged at `1e04c21`; master CI `50665155325`, E2E 28/28) |
| BA-xcut-27 | P3 | Shutdown hooks se uključuju dvaput u API bootstrapu | zatvoreno (W1.19, PR #226 merged at `9c06ac4`; CI `50675155796` i post-merge `50677594584` zeleni) |
| BA-xcut-28 | P3 | Recent request log je samo process-local volatilni buffer | zatvoreno (W1.20; [493](../implementation/493-w120-ba-xcut-28-postgres-recent-request-log.md); PostgreSQL/Redis CI i verified post-merge E2E spec 64 green) |
| BA-xcut-29 | P3 | Nema SBOM/provenance/signing dokaza u deploy ugovoru |zatvoreno |
| BA-xcut-30 | P3 | Secret minimum od 16 bajtova i fallback derivacije nisu centralno klasifikovani po purposeu | zatvoreno |
| BA-xcut-31 | P3 | 6/31 direktnih suiteova compile-blokirano je bez generated Prisma artefakta | zatvoreno |
| BA-xcut-32 | P3 | Seed koristi zaseban client mimo common pool/metrics/startup konfiguracije | zatvoreno (W1.21, [494](../implementation/494-w121-ba-xcut-32-shared-seed-prisma-client.md), PR #232 CI/PG+Redis/E2E i Perf zeleni) |

## 14. Ocjena

| Dimenzija | Težina | Ocjena | Ponderisano |
|---|---:|---:|---:|
| Security, secrets i privilege separation | 20% | 2,0 | 0,40 |
| DB lifecycle, transakcije i migracije | 20% | 2,5 | 0,50 |
| Redis, BullMQ i worker pouzdanost | 15% | 3,0 | 0,45 |
| HTTP bootstrap, validation i error granice | 15% | 6,0 | 0,90 |
| Observability i operabilnost | 10% | 4,0 | 0,40 |
| Build, container i supply chain | 10% | 1,5 | 0,15 |
| CLI/seed sigurnost | 5% | 2,5 | 0,13 |
| Testovi i dokaz | 5% | 5,5 | 0,27 |
| **Ukupno** | **100%** |  | **3,20/10** |

Ocjena nije umanjena zato što infrastruktura nema mnogo koda, nego zato što se njen blast radius proteže na svih 43 modula. Dobre lokalne helper implementacije ne kompenziraju root runtime, široke DB privilegije, nešifrovan dependency transport, fail-open scheduler/authz semantiku i nereproduktivan image.

## 15. Obavezni redoslijed sanacije

1. Odvojiti release migrator credential/job od restricted API/worker role; uvesti schema compatibility gate, backup/restore dokaz i expand-contract policy.
2. Izgraditi non-root, digest-pinned, minimalni production image sa strict `npm ci`, production-only dependency slojem i container hardeningom.
3. Uvesti obavezni DB/Redis TLS, CA/server identity, environment namespace i centralnu startup config shemu.
4. Učiniti authorization invalidation security-sigurnim: version authority/revocation mora preživjeti Redis grešku bez stale privilege prozora.
5. Scheduler startup mora imati retry/reconcile i readiness koji ostaje crven dok obavezni rasporedi/queue veze nisu spremni.
6. Dodati worker drain/deadline/forced-exit, queue-aware health i shutdown integration test.
7. Standardizovati CLI target fingerprint, dry-run/apply/confirm/reason/operator audit, least-privilege credential i resumable batch ugovor.
8. Centralizovati request ID trust policy, log redaction, metric cardinality i trace propagation.
9. Dodati migration/container/TLS/multi-replica/restore testove i osigurati generated Prisma artefakt u reproducibilnom CI-u.

## 16. Zaključak

Cross-cutting sloj ima korisne temelje, posebno HTTP validaciju, error envelope, eksplicitni pool i testirane male helper-e. Ovaj zaključak opisuje audit baseline od 2026-10-23; pojedinačni finding closeouti su naknadno evidentirani u nastavcima ispod, dok preostali otvoreni nalazi i dalje važe.

## 17. Implementacijski dodatak — W1.14 `BA-xcut-19` (2026-10-29)

Globalni enhancer-i više nisu registrovani u `InstallModule`, `AuthorizationModule` ili `ObservabilityModule`. Novi `GlobalHttpPolicyModule`, uvezen samo u API `AppModule`, centralno instancira `InstallSetupGuard`, `AdminReadOnlyInterceptor` i `HttpRequestExceptionFilter`, a `APP_GUARD` / `APP_INTERCEPTOR` / `APP_FILTER` veže sa `useExisting`. Redoslijed manifest registracije je guard → interceptor → filter; Nest zadržava vlastiti dispatch red po enhancer kategoriji.

`InstallModule` izvozi `InstallSetupService`, a `AuthorizationModule` izvozi `AuthorizationContextLoader` i `ReadOnlyModeConfigurationLoader`, pa centralni modul dobija eksplicitne DI granice umjesto skrivenog oslanjanja na root import red. Postojeće implementacijske klase, HTTP pravila i worker root ponašanje nisu mijenjani; `WorkerModule` ne uvozi HTTP policy.

Dokaz obuhvata:

- TypeScript AST gate u `npm run wiring:check` i schema-v3 `backend-wiring-manifest.json`, sa tačnim centralnim vlasnikom, provider klasama i redoslijedom;
- Node manifest testove koji odbijaju nedostajući, dupliran, preuređen ili pogrešno implementiran provider, APP token u feature modulu i HTTP policy u worker rootu;
- Jest test stvarnog Nest `@Module` metadata ugovora, `useExisting` veza, export granica i pozitivnih/negativnih manifest slučajeva;
- API/worker wiring compile testove i postojeće guard/interceptor/filter behavior testove.

Lokalno: `nest build` prošao; `wiring:check` inventariše 99 controllera / 641 rutu i 3 globalna providera; `wiring:test` **13/13**; `test:wiring` **5 suite / 13 testa**; ciljane implementacijske suiteove **6 / 22 testa**; `audit:traceability` **700/700, 475 zatvoreno / 225 otvoreno** — zeleni. ESLint nad izmijenjenim fajlovima: **0 warninga**. Repozitorijski `eslint --max-warnings=0` nije zelen zbog 13 postojećih warninga u nepovezanim suiteovima; nijedan nije mijenjan. Nema DB/Redis promjene ni migracije, pa zaseban integration test nije primjenjiv. Full E2E ostaje odgođen do kraja vala prema planu.

CI/PR/merge dokaz je evidentiran: PR [#207](https://github.com/mudzy992/help-desk-enterprise/pull/207) je merged na [`469b55d`](https://github.com/mudzy992/help-desk-enterprise/commit/469b55d41d0a9a79f87ba9965394a3e0607bc833), a nezavisni post-review closeout je u članku [487 §6](../implementation/487-w114-ba-xcut-19-central-global-http-policy.md) i PR [#221](https://github.com/mudzy992/help-desk-enterprise/pull/221). Ostali globalni infrastrukturalni nalazi iz audita 44 ostaju otvoreni; W1.14 ne mijenja APP_PIPE, middleware, route auth semantiku ni test pragove.

## 18. Implementacijski dodatak — W1.15 `BA-xcut-21` (2026-12-15)

`backend/src/common/observability/metric-cardinality.contract.ts` sada centralno definiše finite metric label vrijednosti, retention TTL-ove i budžete. `http-route-label.ts` koristi samo framework route template, rezerviše `__unmatched__`, ograničava admitted route set i normalizuje HTTP method/status. HTTP request metrike, login-security, asset operations, WebSocket room labels/heartbeat, event-loop gauge i change-downtime drift writeri troše zajednički ugovor; login-security memory fallback periodično briše istekle bucket entryje. Redis key estimator uključuje djelimični minute bucket; trenutno procjenjuje **1.754 / 2.000** ključeva. Runtime route-label limit je 768 (uključujući fallback); theoretical HTTP series maksimum je **36.864 / 40.000**.

API bootstrap sada registruje ingress middleware prije body parsera i izvršava downstream request continuation unutar validiranog W3C `traceparent`/`tracestate` konteksta. BullMQ root config uključuje propagation adapter; job metadata ima samo bounded W3C fields, bez request/job payloada. `OpsSignalCollector` read-only Queue instance sada također prenose root telemetry i prefix (unit test). Unit test pokriva HTTP middleware, route/cardinality i W3C/BullMQ context; real-Redis API → queue → worker propagation spec je registrovan u isolated integration runneru.

CI dobija `metrics:cardinality:check` i `metrics:cardinality:test`; prvi provjerava wiring route manifest, canonical templates, HTTP series i Redis TTL/key budžete, drugi dokazuje limit i negative cases. Lokalno: `nest build` i TypeScript compile su prošli; post-review Jest selekcija **16 suite putanja** dala je **14 suiteova / 64 testa passed**, uz **2 real-Redis suitea / 2 testa skipped** zbog nedostajućeg lokalnog `REDIS_HOST`; `db:migration-timeline:check` je prošao, `:test` **11/11**; cardinality je **514/768** route labels, **36.864/40.000** HTTP series i **1.754/2.000** Redis keys, cardinality testovi **3/3**, integration harness **30/30**, `wiring:check` 99 controllera / 641 ruta / 3 providera, `wiring:test` **13/13**, `test:wiring` **5 suite / 13 testa**, `audit:traceability` **700/700, 476 zatvoreno / 224 otvoreno**. ESLint nad 31 izmijenjenim TypeScript/`.mjs` fajlom nema warninga; puni `npm run lint` exit 0 uz 13 warninga u šest nepovezanih baseline fajlova. Production audit je prošao na `high` pragu, uz pet postojećih moderate advisory-ja u ExcelJS → archiver → glob lancu. Prvi PR CI [`49485798180`](https://github.com/mudzy992/help-desk-enterprise/actions/runs/49485798180) pao je prije integration suites zbog vremenski osjetljivog timeline fixturea (100 očekivano / 99 aktuelno); commit `42cbeec` pinnao je provjeru na `baseline.takenAt`. Raniji push CI [`49489202340`](https://github.com/mudzy992/help-desk-enterprise/actions/runs/49489202340) i završni PR CI [`49493830184`](https://github.com/mudzy992/help-desk-enterprise/actions/runs/49493830184) su zeleni. Finalni PostgreSQL + Redis job [`152366967964`](https://github.com/mudzy992/help-desk-enterprise/actions/runs/49493830184/job/152366967964) prošao je za 22m46s, uključujući migration chronology i real integration suites; runner je imao `REDIS_HOST=127.0.0.1`, a W1.15 API → BullMQ → worker spec je registrovan. Raw per-spec log nije dostupan, pa se zaseban test-count za propagation spec ne tvrdi. K6 smoke [`49493830160`](https://github.com/mudzy992/help-desk-enterprise/actions/runs/49493830160) i mapirani PR E2E critical flows [`152371213567`](https://github.com/mudzy992/help-desk-enterprise/actions/runs/49493830184/job/152371213567) su passed. PR #209 je mergean na [`3703c31`](https://github.com/mudzy992/help-desk-enterprise/commit/3703c31ca600a7e2a321f134a7ed2383f641d784); post-merge master CI [`49497720912`](https://github.com/mudzy992/help-desk-enterprise/actions/runs/49497720912) je prošao, uključujući mapirani critical-flow E2E [`152384470677`](https://github.com/mudzy992/help-desk-enterprise/actions/runs/49497720912/job/152384470677). PG+Redis job je u post-merge runu bio skipped po change-scopeu, pa je stvarni Redis dokaz pre-merge job iznad. Full E2E ostaje odgođen do kraja vala. Nema DB migracije.

**W1.15 closeout:** `BA-xcut-21` je zatvoren nakon mergea PR #209 na [`3703c31`](https://github.com/mudzy992/help-desk-enterprise/commit/3703c31ca600a7e2a321f134a7ed2383f641d784). Finalni PR/Redis dokaz je [`49493830184`](https://github.com/mudzy992/help-desk-enterprise/actions/runs/49493830184) / PostgreSQL + Redis job [`152366967964`](https://github.com/mudzy992/help-desk-enterprise/actions/runs/49493830184/job/152366967964); post-merge master CI [`49497720912`](https://github.com/mudzy992/help-desk-enterprise/actions/runs/49497720912) je prošao, ali je njegov PG+Redis job skipped po change-scopeu. Traceability je 700/700 (476 zatvoreno / 224 otvoreno). Puni repository lint zadržava 13 poznatih baseline warninga. Ovaj paket implementira context propagation, ali ne uvodi span exporter, collector endpoint ni external tracing backend. Full E2E ostaje odgođen do kraja vala; ostali nalazi iz audita 44, uključujući rate limiting, ostaju van scopea.

## 19. W1.16 `BA-xcut-22` closeout — globalni inbound HTTP rate limit

`backend/src/common/global-http-policy/` sada sadrži globalni API ingress limiter sa podrazumijevanim budžetom **3.000 zahtjeva/IP/60 s**. API bootstrap podešava Express `trust proxy` iz `TRUST_PROXY`, koristi `request.ip` bez ručnog parsiranja `X-Forwarded-For` i montira limiter prije JSON/urlencoded parsiranja i Nest ruta; CORS preflight se takođe broji. Fiksni Redis prozor koristi jedan hash, purpose-separated HMAC field (bez plaintext IP-a), atomarni Lua increment, TTL i bounded overflow. Produkcijski HMAC ključ mora biti kanonski base64 za 32 bajta; `ops/redis-acl.line` dopušta namespaced `production:servicedesk:...` key, a Compose prosljeđuje limiter i trusted-proxy env.

Tokom Redis outage-a svaki API proces prelazi na capped local map, loguje eksplicitni `degraded`/`recovered` signal bez IP-a i nastavlja lokalno enforcement; budžet tada nije cluster-wide. Samo kvar lokalnog store-a vraća 503. `429 GLOBAL_HTTP_RATE_LIMITED` i `503 GLOBAL_HTTP_RATE_LIMIT_UNAVAILABLE` nose standardni envelope i retry/cache/request-id headere. Operativni detalji, konfiguracija i outage runbook su u [`rate-limits.md §7`](../../ops/rate-limits.md#7-globalni-inbound-http-limit-w116-ba-xcut-22) i [`redis-down.md`](../../ops/runbook/redis-down.md); implementacija i dokaz su u [`489-w116-ba-xcut-22-global-http-rate-limit.md`](../implementation/489-w116-ba-xcut-22-global-http-rate-limit.md).

Lokalno: `nest build` je prošao; direktni acceptance **7 suiteova / 51 testova**, `test:wiring` **5 suiteova / 14 testova**, wiring **99 controllera / 641 ruta / 3 APP_* providera**, integration harness **30/30**, E2E selector **22/22**, traceability **700/700 (476 zatvoreno / 224 otvoreno)**. Real Redis 7.2.5 suite je prošao pod ACL korisnikom iz `ops/redis-acl.line` sa `REDIS_KEY_PREFIX=production:servicedesk`; fizički namespaced key i odbijanje unprefiksiranog ključa su zasebno provjereni. Full lint je exit 0 uz 13 baseline warninga u nepovezanim fajlovima; izmijenjene TypeScript/`.mjs` datoteke su čiste sa `--max-warnings=0`.

PR #211 je na `df3236a` dobio zeleni CI run [`49537721179`](https://github.com/mudzy992/help-desk-enterprise/actions/runs/49537721179): backend build/full Jest, PostgreSQL + Redis integration (**30m39s**), frontend build/test, container/supply-chain, Docs guard, mapped E2E critical flows i `CI gate` su prošli. Browser check [`152522231065`](https://github.com/mudzy992/help-desk-enterprise/actions/runs/49537721179/job/152522231065) bilježi **2 passed / 0 failed / 0 flaky / 0 skipped**; selector guard **22/22** i lokalna simulacija cijelog diff-a `specs=47`, `fallback=false`. Perf smoke [`49537720943`](https://github.com/mudzy992/help-desk-enterprise/actions/runs/49537720943) je također **success**: **12/12 k6 pragova passed**, nema service-catalog contract ni neočekivanih HTTP/network/catalog failure labela; query-budget avg **2.683 / 50.952** application requests naspram kapije **3.24**, p95/max **8/60**, a `/services` avg **7.989** preko 1.262 zahtjeva. API-log sažetak nema non-2xx odgovore. Historijski Perf run [`49531504184`](https://github.com/mudzy992/help-desk-enterprise/actions/runs/49531504184) ostao je failed (dvije catalog failures, `http_req_failed`, query avg **4.974 / 5.717**); artifact/log preuzimanje vraća `EOF`, pa tačan uzrok starog pada nije potvrđen. Novi smoke uključuje tagovane `status`/`error_code` i catalog-field dijagnostike uz Redis-backed CI budžet **100.000/IP/60 s**. To uklanja shared-loopback limiter kao testni confound, ali **ne dokazuje da je limiter uzrok starog pada**. Trenutni Perf smoke je zelen; PR #211 merged je na [`953b219`](https://github.com/mudzy992/help-desk-enterprise/commit/953b2191fe1c49b01de06dbbfc204e83dc220e23). Nezavisni post-review nalazi su u [489 §5](../implementation/489-w116-ba-xcut-22-global-http-rate-limit.md); ne utvrđuju uzrok historijskog Perf pada.

### W1.8 post-review korekcija — 2026-12-19

Nezavisna provjera reprodukovala je lifecycle false negative za contract SQL unutar dollar-quoted `DO` tijela, te utvrdila da `unknown` SQL prolazi validaciju bez upozorenja. Korekcija i regresijski dokaz su evidentirani u [481 §6](../implementation/481-w18-ba-xcut-13-migration-lifecycle.md): executable PL/pgSQL ostaje vidljiv, dinamički `EXECUTE` zahtijeva contract approval, a unknown naredbe odbacuju CI gate. Prethodni opis/rezultati u ovom auditu i implementacijskom izvještaju opisuju originalni merge i nisu dokaz korekcije. Trenutni lokalni korpus: 155 migracija, 17/17 lifecycle testova; PR [#215](https://github.com/mudzy992/help-desk-enterprise/pull/215) otvoren je; CI i redeploy još nisu dokazani.

### W1.9 post-review korekcija — 2026-12-19

Nezavisna reproba je pokazala da novi datum „danas” koji sortira ispred zamrznutog maksimuma prolazi kad se `order.json` ažurira, i da nedostajući/prazan order manifest prolazi kao valjan. U [482 §8](../implementation/482-w19-ba-xcut-14-migration-timeline.md) evidentirana je korekcija: novi prefiks mora biti na dan baseline snapshot-a ili kasniji, bez budućeg datuma; release-order manifest mora biti potpun i tačan, a stale historijsko prihvatanje ne prolazi tiho. Lokalni testsuite je 14/14, stvarni korpus gate je zelen; PR/CI/redeploy korekcije nisu još dokazani. Nema migracije.


### W1.10 post-review korekcija — queue DI fail-closed — 2026-12-19

`HealthController` je primao integration queue kao `@Optional()`, pa pogrešno sastavljen API mogao bi readiness-ju reći da je queue `ok`. [483 §7](../implementation/483-w110-ba-xcut-12-readiness-write-queue.md) bilježi popravku: `HealthModule` uvozi `IntegrationQueueCoreModule`, a kontroler zahtijeva queue token; `AppModule` test razrješava kontroler. Fokusirani health testovi i lint su prošli lokalno; CI za izmjenu još nije potvrđen. Nema migracije ni DB operacije.

W1.10 post-review follow-up uključuje i strict backend lint gate: `npm run security:unused-code` (ESLint `--max-warnings=0`) je sada CI lint komanda. Dva unused-code warninga iz annotations-a runa `50535152681` su očišćena; puni lint prolazi bez upozorenja.


### W1.11 post-review provjera — live reconnect dokaz

Nezavisni pregled `redis-reconnect-contract.mjs` našao je da CI skripta provjerava reconnect schedule kao funkciju, ali ne dokazuje oporavak **iste** ioredis veze nakon pada i povratka TCP puta. Korekcija dodaje reconnect relay test; detalji i granice dokaza su u [484 §7](../implementation/484-w111-ba-xcut-15-redis-reconnect-contract.md). `50542170547` je zelen, ali njegov PostgreSQL + Redis job bio je skipped po change-scopeu; zato se ne računa kao izvršenje nove probe. W1.11 post-review CI potvrda je još otvorena. Nema produkcijske DB operacije.


### W1.19 `BA-xcut-27` — zatvoreno

`main.ts` je pozivao `enableShutdownHooks()` dva puta. W1.19 uklanja samo kasniji duplikat, čuvajući postojeću registraciju i `beforeExit` cleanup event-loop monitora. Izvršni regression test je prvo pao s dvije registracije, a nakon izmjene prolazi 1/1. PR #226 je spojen na `master` (`9c06ac4`); PR CI `50675155796` i post-merge CI `50677594584` su zeleni, uključujući mapirani E2E. Detaljni dokaz i ograničenja su u [492](../implementation/492-w119-ba-xcut-27-single-shutdown-hook.md). Nema DB/Redis promjene, migracije ni deploymenta.
