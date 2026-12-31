# Pozadinski audit 40 — `observability`

**Status:** audit završen  
**Datum:** 2026-10-23  
**Rizik modula:** visok  
**Baseline ocjena:** **4,08/10**  
**Nalazi:** 4 P1, 10 P2, 4 P3

## 1. Izvršni sažetak

`observability` ima dvije različite odgovornosti: osjetljivi Support Bundle export i dva periodična log-based metrics helpera za event-loop lag i broj WebSocket klijenata. Na početnom audit baselineu bundle je mogao sadržati široki config snapshot, audit chain i do 50.000 recent log zapisa u ZIP-u za SuperAdmina; W9.15/W9.16 su kasnije prešli na ograničen streaming/admission tok, W9.17 je dodao export-time redakciju, a W9.18 je uveo step-up i four-eyes approval. Ovaj audit čuva baseline i trenutni status nalaza; paketni detalji su u 510–513.

Početni audit baseline je bio **4,08/10**. Četiri P1 nalaza tada su proizlazila iz osjetljivosti i neograničenog synchronous request workflowa: cijeli audit/config/log sadržaj i finalni ZIP mogli su istovremeno biti u memoriji, bez row/byte/time/concurrency limita. W9.15/W9.16 su adresirali streaming i admission; deployment filesystem, disk quota i RSS granice ostaju u paketu 511.

Na audit baselineu, prije W9.17, recent logs su bez centralne redakcije čuvali i izvozili proizvoljne logger poruke. Logger hvata string, `Error.message` ili JSON objekat iz svih modula; repo već sadrži logove sa transportnim greškama, adresama, identifikatorima i provider odgovorima. Audit export je također izlagao proizvoljne metadata vrijednosti. W9.17 dodaje heuristički export-time filter za recent log `context`/`message`/`requestId` i audit JSON/CSV/snapshot redove; lokalni regresijski skup prolazi. Originalni kodni head PR-a #255 prošao je CI/PG+Redis i Perf; dokumentacijski checkpointi `c19a580` i `fb831bf` prošli su CI/Perf nakon rerunova, a checkpoint `19fb349` prošao je CI/PG+Redis i Perf na attemptu 1. Prvi integration/E2E padovi nisu ponovljeni, a root cause nije utvrđen; runner probe nije dokaz dostupnosti iz korisničkih mreža. PR #255 je mergean kao `6ee632b`; master CI `52088647951` i E2E critical-flows job prošli su nakon deploy-wait/attestation. Nakon mergea W9.18, spec 64 prošao je **1/1** u workflow dispatchu [`52277687167`](https://github.com/mudzy992/help-desk-enterprise/actions/runs/52277687167), te kao dio **21/21** odabranih testova u [`52278310244`](https://github.com/mudzy992/help-desk-enterprise/actions/runs/52278310244); E2E preflight i disposable-target attestation prošli su. Deploy-wait je u oba dispatcha bio `skipped`, pa se ne tvrdi da je test izvršen na merge SHA-u ili produkcijskom deploymentu. Korisnik je izričito prihvatio W9.17 i W9.18 na osnovu ovih rezultata; `BA-obs-03` je zatvoren.

Na audit baselineu, configuration snapshot je koristio široki config-versioning snapshot, uključujući privatne postavke, routing/SLA/catalog/forms, response template bodies i organizacijske reference. Collector nije imao eksplicitni registry-driven `isSecret` filter na toj export granici i oslanjao se na `getPrivateSettings()`/raniju klasifikaciju; nova pogrešno klasifikovana postavka mogla je ući u bundle. W9.18 je ograničio settings dio na sedam observability policy ključeva, ali je i dalje izvozio poslovne redove. W9.19 implementacija sada emituje dedicated schema v2 (`schemaVersion`, `capturedAt`, allowlistani `settings`, count-only `inventory`), ponovo provjerava `visibility === 'secret'` i runtime tip na read i JSON boundary, te više ne čita/izvozi routing/SLA/catalog/form/template/playbook redove, identifikatore ni slobodni poslovni sadržaj. Manifest objavljuje uključenih sedam setting ključeva i kategorije koje su namjerno izostavljene. Lokalni observability Jest skup **12 suite / 63 test**, `nest build`, puni ESLint, wiring **99/645**, traceability **700/700** (testovi **24/24**) i Docs guard/tests (**32/8/10; 9/9**) prolaze. PR [#257](https://github.com/mudzy992/help-desk-enterprise/pull/257) je bio otvoren u tadašnjem W9.19 checkpointu; implementation-head CI [run `52307189536`](https://github.com/mudzy992/help-desk-enterprise/actions/runs/52307189536) i dokumentacijski checkpoint CI [run `52312103075`](https://github.com/mudzy992/help-desk-enterprise/actions/runs/52312103075) te Perf [runs `52307189613`](https://github.com/mudzy992/help-desk-enterprise/actions/runs/52307189613) / [`52312103064`](https://github.com/mudzy992/help-desk-enterprise/actions/runs/52312103064) su passed. Izolovani PostgreSQL + Redis jobs [`161768581889`](https://github.com/mudzy992/help-desk-enterprise/actions/runs/52307189536/job/161768581889) i [`161785210033`](https://github.com/mudzy992/help-desk-enterprise/actions/runs/52312103075/job/161785210033), oba s korakom `Run real PostgreSQL integration suites`, prošli su; W9.19 synthetic integration shard je registrovan u disposable per-suite runneru. Lokalni Jest collect je i dalje 1 skipped jer URL nije postavljen. Implementation-head PR run je imao E2E jobs `skipped`; dokumentacijski checkpoint E2E critical-flows smoke [`161790205651`](https://github.com/mudzy992/help-desk-enterprise/actions/runs/52312103075/job/161790205651) prošao je **28/28** uz uspješnu disposable-target attestation; deploy-wait je bio `skipped`, a spec 64 je deferred do post-merge deploy-gated runa. Kasniji accepted dispatch [`52511176069`](https://github.com/mudzy992/help-desk-enterprise/actions/runs/52511176069) prošao je odabrane specove 56,57,58,59,60,63,64 (**12/12**), uključujući spec 64; korisnik je prihvatio dnevni CI kao zelen, pa je `BA-obs-05` zatvoren. Nije pokrenut dodatni E2E rerun.

Na audit baselineu, bundle je bio omogućen po defaultu sa sva tri osjetljiva dijela uključena. Postojeća SuperAdmin sesija je mogla bez password/MFA step-upa, razloga/ticket reference ili drugog odobravatelja pokrenuti one-click GET download globalnog security/audit/config skupa. W9.18 sada traži svjež purpose-bound identity proof, razlog, exact scope, nezavisno lokalno odobrenje i jednokratni download; legacy `GET /support-bundle` je uklonjen. `BA-obs-04` je zatvoren po korisničkom prihvatanju nakon speca 64 u runovima [`52277687167`](https://github.com/mudzy992/help-desk-enterprise/actions/runs/52277687167) (1/1) i [`52278310244`](https://github.com/mudzy992/help-desk-enterprise/actions/runs/52278310244) (21/21 odabrani testovi), na attested disposable targetu. Deploy-wait je u oba dispatcha bio `skipped`, pa se ne tvrdi da su testovi dokazano izvršeni na merge SHA-u.

Na audit baselineu nije bilo service/controller integration testa, size/concurrency/load testa, PII/secret redaction testa, interrupted downloada ni audit-failure scenarija. W9.15/W9.16 su dodali streaming arhivu i admission granice, a W9.17 targeted canary regressions. PR #255 originalni kodni head prošao je CI/PG+Redis i Perf. Dokumentacijski checkpoint `c19a580` prošao je na attemptu 2 poslije jednog neponovljenog `health-controller.integration.spec.ts` integration pada (166/167 suiteova; root cause nepoznat). Checkpoint `fb831bf` također je prošao na attemptu 2 poslije E2E attempt-1 timeouta u specu 63 tokom runner health-probe problema; workflow je zabilježio mogući `stack-suspect`, ne dokaz korisničke mreže. Checkpoint `19fb349` CI `52012210720` i Perf `52012210722` prošli su na attemptu 1; PR deploy-wait je bio `skipped`. PR #255 je potom mergean; master CI `52088647951` E2E critical-flows job `161064277697` prošao je nakon deploy-wait/attestation. W9.18 kodni head `d9639d1` prošao je CI `52246538168` i Perf `52246538167`; PR deploy-wait/spec 64 bio je `skipped`. Nakon mergea PR #256 (`823a1fda2feac723de18b2237d47b846a0e7167a`), izolovani spec 64 prošao je 1/1 u workflow dispatchu `52277687167`, a širi odabrani skup prošao je 21/21 u `52278310244`, uz preflight i attested disposable-target checks. Deploy-wait je u oba dispatcha bio `skipped`, pa ovi rezultati ne dokazuju izvršenje na merge SHA-u. Korisnik je izričito prihvatio oba paketa; `BA-obs-03` i `BA-obs-04` su zatvoreni. Ne tvrditi produkcijski deployment.

## 2. Opseg i inventar

- 14 produkcijskih TypeScript fajlova;
- 5 direktnih specova;
- 657 direktno izmjerenih produkcijskih LOC (registar navodi 671);
- 1 controller, 1 support bundle servis, configuration loader i helpers;
- audit baseline: 1 SuperAdmin download endpoint; after W9.18: `GET /support-bundle/requests` read-only list plus three POST commands (request, approve, one-time download);
- config snapshot, audit export i in-process logs kao tri data sourcea;
- event-loop lag i WebSocket client-count log reporteri;
- nema vlastitog Prisma modela, queue joba, object storage lifecyclea ni export ledgera.

Cross-cutting request logger/buffer i config/audit collectori su pregledani jer direktno određuju sadržaj arhive. Njihove šire implementacije bit će ponovo obuhvaćene u jedinici 44.

## 3. Authorization i sensitive-operation model

Controller zahtijeva:

- validnu session autentikaciju;
- role `SUPER_ADMIN`;
- permission `supportBundle.export`;
- validan actor user ID;
- `Cache-Control: no-store`.

To je snažnija zaštita od obične permission provjere. Compatibility spec na početnom baselineu nije kompilirao zbog generated Prisma tipova; to je dio otvorenog `BA-obs-18`, ne dokaz zatvaranja tog nalaza u W9.18. Ova route inventory bilješka opisuje baseline; aktuelne rute su navedene pod W9.18 niže.

Support bundle je mnogo osjetljiviji od standardnog read endpointa. Na početnom audit baselineu nisu postojali:

- recent-auth/password/MFA step-up;
- obavezni reason, incident/ticket ID ili recipient purpose;
- approval/four-eyes opcija;
- export scope/time range izbor;
- per-user/per-tenant cooldown;
- active-session revocation recheck izvan standardnog guarda;
- watermark u svim fajlovima;
- download confirmation sa procjenom sadržaja/veličine.

Kasniji paketi mijenjaju baseline: W9.16 dodao je deployment-wide i per-actor admission/cooldown; W9.18 dodao je svježi purpose-bound identity proof, reason, nezavisno odobrenje, allowlisted section scope i jednokratni download. W9.18 scope nije date-window filter za audit chain; šire audit scope/time/integrity ostaje u `BA-obs-06`. Zasebni tenant cooldown, dodatna revocation provjera izvan standardnih guardova, potpuni watermark i eksplicitna potvrda sadržaja/veličine nisu acceptance tvrdnje W9.18.

Na audit baselineu, `GET /support-bundle` pokretao je skupu auditiranu export operaciju. W9.18 je uklonio legacy GET download: sada su request/approve/download eksplicitni POST commandi, a GET služi samo za read-only listu otvorenih zahtjeva. W9.22 implementacija je mergeana kao `e0518077af2877ccbba832f69cb1cfdb3410085c`; PR CI/Perf su zeleni. Selector replay pokazuje da PR E2E nije birao spec 64, a post-merge CI `52771530285` je koristio fallback `01,02,03,15,22,54,63` (28/28) bez speca 64. Targeted dispatch `52775541380` na tom merge SHA-u izvršio je spec 64 **1/1** uz disposable-target attestation. E2E deploy-wait check-run annotation u post-merge runu potvrdio je running commit `e051807`; korisnik je potvrdio uspješan Coolify produkcijski redeploy za merge SHA, pa je `BA-obs-08` zatvoren. Detalji su u [paketu 517](../implementation/517-w922-ba-obs-08-support-bundle-get-prefetch-csrf.md).

## 4. Neograničena generacija u API procesu

**Baseline snapshot prije W9.15/W9.16:** koraci ispod opisuju tadašnju full-memory JSZip implementaciju, ne aktuelni bounded stream/admission tok. W9.15/W9.16 promjene su dokumentovane nakon ovog baseline pregleda.

`createArchive()` sekvencijalno:

1. čita konfiguraciju;
2. prikuplja široki config snapshot kroz brojne full-table queryje;
3. učitava cijeli audit chain;
4. serializuje oba skupa u velike stringove;
5. kopira recent log entries u JSONL string;
6. dodaje stringove u JSZip;
7. DEFLATE kompresuje kompletan ZIP u `Buffer`;
8. tek tada zapisuje audit i vraća buffer.

U peak memoriji mogu istovremeno postojati ORM objekti, mapped objekti, JSON stringovi, ZIP entry buffers i finalni compressed buffer. Nema limita broja audit redova, template/form/service zapisa, bytes po dijelu ili ukupnog ZIP-a. Audit `snapshotExportJson()` poziva `listChain()` bez datumske/pagination granice. Config snapshot učitava cijele tabele i template bodies. JSZip nije streaming i kompresija koristi CPU/event loop API procesa.

Na tom baselineu nije bilo distributed locka, concurrency semafora, request timeouta ni rate limita. W9.16 je kasnije dodao Redis-based deployment/actor admission, monotonic deadline i abort cleanup; API worker job, progress i encrypted object storage nisu dio W9.15/W9.16 scopea.

Baseline arhitektura je tražila bounded worker, cursor streams, per-part/total byte caps, abort, encrypted object storage i TTL download. W9.15 je djelimično promijenio putanju u bounded paged reads + temp-file archive/streaming HTTP response, a W9.16 je dodao admission/cooldown/size/deadline zaštitu. Ovaj audit zato ne opisuje više full-memory JSZip tok kao aktuelno ponašanje; preostale arhitektonske granice su u paketima 510–511 i otvorenim nalazima.

### Napredak W9.15 (paket prihvaćen; zatvoren je samo `BA-obs-01`)

W9.15 zamjenjuje in-memory ZIP `Buffer` putanju sa `archiver` izlazom u privatni privremeni fajl i streamanim HTTP odgovorom. Snimak konfiguracije, audit export i recent-log zapisi čitaju se kroz ograničene stranice; čitanja konfiguracije/kataloga/audita/zapisa koriste `RepeatableRead` transakciju, a prekid/greška uništava djelimičnu arhivu i pokreće cleanup. Sintetički test sa 6.000 usluga provjerava stranice do 128 redova, potpun JSON izlaz i catalog hash; arhiva se vraća kao `Readable`, ne kao `Buffer`.

Nakon remote reconciliation, Faza 0 je ponovo pregledana: dnevni full CI `51746500559` i post-merge master CI nakon W9.14 `51768141535` bili su zeleni. Lokalno su prošli build, lint, wiring (`99 controllera / 642 ruta`), traceability (`700/700`), fokusirana safety matrica (**10 suiteova / 30 testova**) i integration-harness guard (**35/35**). Final-head PR CI [`51790628598`](https://github.com/mudzy992/help-desk-enterprise/actions/runs/51790628598), attempt 2 na SHA-u `d27c8c277d9c835573a65cd6acecb04b4b0926b7`, prošao je; real PostgreSQL + Redis job `160124603679` izvršio je registrovani acceptance spec sa 6.000 stvarnih katalog redova. Perf [`51790628590`](https://github.com/mudzy992/help-desk-enterprise/actions/runs/51790628590) prošao je sve pragove. PR #250 je mergean kao `5f47a16b9611c770fd34186e8f8f9262c7be792e`; post-merge master CI [`51798622189`](https://github.com/mudzy992/help-desk-enterprise/actions/runs/51798622189) je prošao, uključujući E2E critical flows `160139776754` i CI gate `160143884439`. Post-merge PostgreSQL + Redis job `160136481810` je skipped po push change-scopeu; PR job je acceptance dokaz. Prvi PR CI pokušaj pao je u `health-controller.integration.spec.ts`, ali dostavljeni log/artifact nije bio dostupan za utvrđivanje root causea; failed-jobs rerun je prošao i prvi pad ostaje neobjašnjen.

`BA-obs-01` je zatvoren samo za bounded generation opseg ovog paketa. Spool koristi deployment `tmpdir` i zato zavisi od filesystem-backed prostora; ova izmjena ne dokazuje limit disk-kapaciteta ni mjerenje production RSS-a i ne zatvara concurrency/size/time kontrole iz `BA-obs-02`. `BA-obs-02`–`BA-obs-18` i audit 40 §18 ostaju otvoreni/izvan W9.15 acceptancea; detalji i testne granice su u [paketu 510](../implementation/510-w915-ba-obs-01-bounded-support-bundle.md).

### W9.16 (`BA-obs-02`; zatvoreno nakon mergea i post-merge spec-64 dokaza)

Faza 0 je završena. PR #252 je implementirao deployment-wide Redis admission/lease, deployment cooldown i per-actor window, source/archive byte caps, monotoni deadline i abort cleanup; final-head CI [`51838667157`](https://github.com/mudzy992/help-desk-enterprise/actions/runs/51838667157) (uključujući PostgreSQL + Redis integration) i Perf [`51838667151`](https://github.com/mudzy992/help-desk-enterprise/actions/runs/51838667151) su prošli. PR #252 je mergean kao `269451dc077c23d0feb6b4d9d213ebfa93859d45`.

Prvi targeted post-merge dispatch [`51849959789`](https://github.com/mudzy992/help-desk-enterprise/actions/runs/51849959789) pao je na HTTP 429 jer spec 64 je koristio dijeljenog SuperAdmina. Tačan root cause incidenta nije potvrđen i produkcijska admission politika nije mijenjana. Test-only PR #253 (`c43c5fb9c90bb2d3fc630092902c70b3d7f27922`) dodao je run-scoped disposable ADMIN: test ga kreira sa OU scopeom, mijenja privremenu lozinku, promoviše u SUPER_ADMIN, koristi za bundle/recent-request-log asercije i uklanja u cleanupu. PR #253 CI [`51852778339`](https://github.com/mudzy992/help-desk-enterprise/actions/runs/51852778339), Perf [`51852778369`](https://github.com/mudzy992/help-desk-enterprise/actions/runs/51852778369) i targeted E2E [`51852792460`](https://github.com/mudzy992/help-desk-enterprise/actions/runs/51852792460) prošli su; spec 64 je **1 passed / 0 failed / 0 flaky / 0 skipped**. PR #253 je mergean kao `9b8552ff512c374ec0aacca86e90dc4d7f90327a`.

Post-merge master CI [`51856096570`](https://github.com/mudzy992/help-desk-enterprise/actions/runs/51856096570) potvrdio je deploy-wait korak za merged revision prije E2E-a, a spec 64 je prošao **1/1**; E2E critical flows i CI gate su zeleni. Dodatni targeted post-merge dispatch [`51857318940`](https://github.com/mudzy992/help-desk-enterprise/actions/runs/51857318940) prošao je spec 64 **1/1** (dispatch sam po sebi nije deployment attestation). Lokalni real-Redis cross-replica acceptance je **2/2** preko dva odvojena klijenta, a focused observability run je **8 suiteova / 31 test**; PR #252 integration job je acceptance za stvarni PostgreSQL + Redis. Ovim se zatvara samo `BA-obs-02`; produkcijski admission limiti nisu mijenjani. `tmpdir` kapacitet, production RSS i crash-stale artefakti ostaju deployment granice; `BA-obs-03`–`BA-obs-18` i Audit 40 §18 nisu dio ovog paketa. Detalji: [paket 511](../implementation/511-w916-ba-obs-02-bounded-support-bundle-admission.md).

### W9.17 (`BA-obs-03`; prihvaćeno nakon speca 64 i korisničke potvrde)

W9.17 dodaje zajednički export-time redakcijski helper i poziva ga na obje granice serijalizacije: support-bundle recent logovi prolaze kroz JSONL serializer prije `JSON.stringify`, a audit JSON/CSV redovi kroz isti helper prije JSON/CSV pretvaranja (uključujući snapshot stream). Obuhvaćeni su normalizovani nazivi osjetljivih polja, tajne, direktni identifikatori i uobičajeni PII oblici u tekstu; `requestId`, `actorUserId`, `entityId` i `organizationalUnitId` u audit redu eksplicitno su u opsegu i rediguju se. Opaque audit record `id`, vremenska oznaka, akcija/tip i chain hash polja ostaju radi strukture. Redakcija ne mijenja pohranjene audit redove ni hash chain.

Canary regresije pokrivaju email, telefon, IP, bearer/password vrijednosti; implementacijski scope i raniji CI retry detalji su u [paketu 512](../implementation/512-w917-ba-obs-03-support-export-redaction.md). PR #255 je mergean kao `6ee632b19581f260d41141cb0a6d0c044568d32a`; post-merge CI [`52088647951`](https://github.com/mudzy992/help-desk-enterprise/actions/runs/52088647951) i E2E critical-flows job `161064277697` prošli su nakon deploy-waita i disposable-target attestation.

**Acceptance closeout:** nakon mergea PR-a #256, izolovani spec 64 prošao je **1/1** u [master dispatchu `52277687167`](https://github.com/mudzy992/help-desk-enterprise/actions/runs/52277687167). Širi, eksplicitno odabrani skup `50,54,55,56,57,58,59,60,63,64` prošao je **21/21, 0 failed, 0 flaky, 0 skipped** u [dispatchu `52278310244`](https://github.com/mudzy992/help-desk-enterprise/actions/runs/52278310244); taj rezultat uključuje spec 64. E2E preflight i disposable-target attestation bili su uspješni. Raniji [run `52275783817`](https://github.com/mudzy992/help-desk-enterprise/actions/runs/52275783817) prekinut je zbog health-probe timeouta s GitHub runnera: 15 od 29 proba nije dobilo odgovor, a watchdog je zaustavio Playwright. Nije nastao `results.json`; kontekst speca 54 (`page/context/browser closed`, `EPIPE`) bio je posljedica prekida, ne potvrđen funkcionalni neuspjeh. Kasniji uspješni runovi potvrđuju da taj prekid nije testni acceptance pad.

Korisnik je izričito prihvatio `BA-obs-03` i `BA-obs-04` na osnovu speca 64 u runovima `52277687167` i `52278310244`. Time je `BA-obs-03` zatvoren. W9.18 je zaseban paket; nije mijenjao W9.17 redakcijski serializer. Ovi dokazi se odnose na attested disposable testni target, ne potvrđuju produkcijski deployment.

### W9.18 (`BA-obs-04`; prihvaćeno nakon finalnog master speca 64 i korisničke potvrde)

W9.18 uvodi request → independent approval → one-time download tok. Svaki korak koristi server-owned step-up purpose i zahtijeva lokalni `SUPER_ADMIN`; requester ne može sam odobriti, approver potvrđuje identičan allowlisted scope, a download je samo requesteru i jednokratan. Reason je 10–500 znakova; request TTL je 10 minuta, approval TTL 5 minuta, Redis record retention 1 sat, do 100 otvorenih zahtjeva i 50 vraćenih u listi. Redis state/actor lock je TTL/HMAC zaštićen i create/transition su atomski Lua koraci; greške su fail-closed.

Rute su `GET /support-bundle/requests` (read-only lista) i `POST /support-bundle/requests`, `POST /support-bundle/requests/:requestId/approve`, `POST /support-bundle/requests/:requestId/download`; mutirajući odgovori su `no-store`. Legacy `GET /support-bundle` nije registrovan. Config snapshot je ograničen na sedam observability policy ključeva, a archive section selection koristi poseban allowlist; to je W9.18 scope/guard, ne zatvaranje `BA-obs-05` niti potpuni registry-driven secret invariant. W9.17 redaction implementation je nepromijenjena; spec 64 čuva redaction assertion dok dodatno testira four-eyes flow.

Kodni head `d9639d1b4e8b0b847acfee279bec6c12fe237f85` prošao je CI [`52246538168`](https://github.com/mudzy992/help-desk-enterprise/actions/runs/52246538168) i Perf [`52246538167`](https://github.com/mudzy992/help-desk-enterprise/actions/runs/52246538167), uključujući real PostgreSQL + Redis integration i E2E critical-flows job. PR [#256](https://github.com/mudzy992/help-desk-enterprise/pull/256) je mergean na `master` kao `823a1fda2feac723de18b2237d47b846a0e7167a`; puni push CI [`52267845816`](https://github.com/mudzy992/help-desk-enterprise/actions/runs/52267845816), attempt 3, prošao je frontend/backend, container/supply-chain, Docs guard, E2E critical flows i CI gate. E2E sažetak tog CI attempta bio je **28 passed, 0 failed, 0 flaky, 0 skipped**; conditional poslovi, uključujući install-wizard E2E, bili su `skipped`.

**Acceptance closeout:** izolovani spec 64 prošao je **1/1** u [master dispatchu `52277687167`](https://github.com/mudzy992/help-desk-enterprise/actions/runs/52277687167), uz uspješan E2E preflight i disposable-target attestation. Širi odabrani skup `50,54,55,56,57,58,59,60,63,64` prošao je **21/21, 0 failed, 0 flaky, 0 skipped** u [dispatchu `52278310244`](https://github.com/mudzy992/help-desk-enterprise/actions/runs/52278310244); Docs guard i CI gate također su prošli. Runs su workflow-dispatch provjere na master SHA-u i attested disposable targetu; ne predstavljaju potvrdu produkcijskog deploymenta. Prethodni [run `52275783817`](https://github.com/mudzy992/help-desk-enterprise/actions/runs/52275783817) prekinut je nakon GitHub-runner health-probe timeouta i watchdog stopa, bez `results.json`; zabilježeni zatvoreni browser/EPIPE u specu 54 nije potvrđen testni defekt.

Korisnik je izričito prihvatio `BA-obs-04` i `BA-obs-03` na osnovu uspješnog speca 64 u runovima `52277687167` i `52278310244`. Time je `BA-obs-04` zatvoren. Za sigurnu reprodukciju, tačnu komandu i `.env`/attested-disposable-target uslove vidi [paket 513](../implementation/513-w918-ba-obs-04-support-bundle-step-up-approval.md).

## 5. Recent logs i redakcija

`RequestContextLogger` kopira svaku logger poruku u `RecentRequestLogBuffer` bez promjene na ingestion granici:

- string ostaje nepromijenjen;
- `Error` daje `message`;
- objekat se `JSON.stringify`-uje;
- context i requestId se čuvaju;
- pohranjeni entry nema redakciju ni dužinski limit po entryju.

W9.17 rediguje samo export: JSONL serializer obrađuje `context` i `message`, a neprazan `requestId` zamjenjuje oznakom `[redacted]`. Ovo nije schema allowlista niti promjena storage/retention ponašanja.

Buffer je ograničen na 50.000 entries, ali pojedinačni message nije bounded. Jedan veliki log objekat može potrošiti značajnu memoriju i završiti u bundleu. Log poruke mogu nositi email, ticket/entity ID, URL, provider error body, host, query detalj ili accidental credential. **Prije W9.17** Support Bundle je pozivao `JSON.stringify(entry)` bez centralnog export-time PII filtera.

W9.17 dodaje drugi, centralni redakcijski prolaz u JSONL serializeru: message i context čiste se od poznatih tajni i čestih PII oblika, a request ID se uklanja kao korelacijski identifikator prije serijalizacije. To ne mijenja format ni redove pohranjene u PostgreSQL-u. Slučajna imena i druga neprepoznata slobodna poslovna proza nisu potpuno prepoznatljiva heurističkim filtrom; veličina/dubina polja, allowlista i redaction-statistics manifest ostaju izvan paketa (`BA-obs-05`, `BA-obs-15`). Raw stack/body ne postaju automatski dozvoljeni.

W9.23 uvodi tvrdi maksimum od **30 dana** za `RecentRequestLog` (zadana vrijednost ostaje 14) i zaseban maksimum od **24 sata / 1.440 minuta** za recent-log prozor u support bundleu (zadana vrijednost 60 minuta). `RecentRequestLogRetentionService` čita persistent setting pri pokretanju i svakih 60 sekundi; ažurira procesni buffer i poziva DB pruning nezavisno od izvoza. Support-bundle zahtjev više ne mijenja zadržavanje, a `recentLogsMinutes` se ograničava i pri validaciji postavke i pri parsiranju konfiguracije. Ovaj limit se odnosi samo na operativne `RecentRequestLog` zapise, ne na `AuditLog`.

## 6. Audit export privatnost i integritet

Support bundle audit dio je od W9.15 bounded recent snapshot, maksimalno **5.000** redova, bez OU scopea ili date-window izbora. SuperAdmin scope je globalan, ali privacy minimization i dalje zahtijeva purpose/time range. Audit metadata potiče iz svih modula i može sadržati identifikatore, prije/poslije vrijednosti i poslovni kontekst.

W9.17 veže support-bundle snapshot stream i standardni JSON/CSV export za isti export-row serializer, koji prije serijalizacije rediguje poznate osjetljive metadata vrijednosti i top-level actor/entity/OU/request identifikatore. Pohranjeni audit redovi i hash chain ostaju nepromijenjeni. Audit chain se i dalje ne verificira prije uključivanja, manifest ne navodi chain checkpoint/hash status, a sanitizovani red nije dovoljan za nezavisno ponovno računanje hash-a iz izvornog metadata sadržaja. Primatelj zato ne može potvrditi da je izvezeni excerpt potpun ili tamper-evident.

Export action audit se piše tek nakon kompletne ZIP izgradnje. Ako generation padne, memorija nestane, klijent prekine ili audit insert padne, nema attempt/failure evidencije. Ako audit insert padne, archive se ne vraća, ali skupi sensitive read se već dogodio. Potrebni su immutable export intent prije čitanja, status lifecycle (`REQUESTED/RUNNING/READY/DOWNLOADED/FAILED/EXPIRED`), counts/hashes i download audit.

## 7. Granica tajni u snimku konfiguracije

`collectConfigSnapshot()` spaja public i private settings i dodaje routing, calendars, SLA, services, form versions, OUs, groups, global response template bodies i playbooks. To je operativno korisno, ali mnogo šire od minimalne dijagnostike.

Portable config export u drugom dijelu sistema eksplicitno koristi registry `isSecret` callback. Support bundle collector nema takav callback ni assertion. Čak i ako `getPrivateSettings()` danas isključuje `secret` visibility, sigurnost zavisi od ispravne klasifikacije svake sadašnje i buduće postavke. Nema testa koji iterira registry i dokazuje da nijedan secret key/value/private key/certificate/token nije u outputu.

W9.19 je prihvaćen nakon zelenog dnevnog CI-ja: dispatch [`52511176069`](https://github.com/mudzy992/help-desk-enterprise/actions/runs/52511176069) prošao je odabrane specove 56, 57, 58, 59, 60, 63 i 64 (**12/12**), uključujući spec 64, a korisnik je prihvatio dnevni CI kao zelen. Raniji push [`52467916749`](https://github.com/mudzy992/help-desk-enterprise/actions/runs/52467916749) prošao je **28/28 ukupno** bez potvrđenog per-spec izvještaja; scheduled run [`52476364585`](https://github.com/mudzy992/help-desk-enterprise/actions/runs/52476364585) bio je watchdog/health-probe prekid, ne dokaz testa. W9.19 implementacija uvodi dedicated diagnostic schema v2 sa zatvorenim root/inventory field allowlistama, settings allowlistom i registry-driven secret exclusion na čitanju i serijalizaciji. Strukturni config sadržaj je sveden na agregatne brojeve; environment-bound IDs/URLs, response template bodies, form schemas i playbook text se ne čitaju niti izvoze. Svaki budući izvoz tih detalja zahtijeva zaseban opt-in i preview, izvan ovog paketa. Manifest navodi dozvoljene setting ključeve i izostavljene kategorije. Nije pokrenut dodatni E2E rerun.

W9.20 (`BA-obs-06`) je zatvoren nakon što je potvrđen i ciljani E2E acceptance. Audit dio bundle-a ima date-only UTC prozor do **31 uključivih dana**, OU/descendant/global filter, DB preflight `maximumRecords + 1`, keyset stranice do **100**, limit **1.000 zapisa / 4 MiB ukupnih metadata / 256 KiB po zapisu / 8 MiB serijalizovanog JSON-a**, SHA-256 tačnih redigovanih export bytes, per-record chain-hash provjeru i manifest integrity summary koji ne tvrdi kontinuitet filtriranog lanca. Archive builder provjerava digest/byte mismatch; nepoznata hash verzija pada closed kao integrity mismatch. U specu 64 testni zahtjev za scope-mismatch slao je `scope: ["audit"]` bez DTO-obaveznog `auditSelection`, pa je validacija vraćala 400 prije očekivanog servisnog 409; test sada šalje validan jednodnevni UTC izbor sa `organizationalUnitId: null`. Dnevni run [`52704073539`](https://github.com/mudzy992/help-desk-enterprise/actions/runs/52704073539) ostaje historijski neuspješan i nije predstavljen kao zelen: **132 passed / 1 failed / 1 flaky / 2 skipped**; zasebni spec 24 timeout prošao je retryjem, a dva skipped testa nisu prošla. Popravljeni spec 64 prošao je **1/1** bez retryja u [dispatchu `52714299972`](https://github.com/mudzy992/help-desk-enterprise/actions/runs/52714299972) na testnom SHA-u `b5f8d1b`; preflight i disposable-target attestation prošli su, deploy-wait je bio skipped, pa se ne tvrdi deployment tog SHA-a. W9.20 backend/frontend/build dokazi su u [paketu 515](../implementation/515-w920-ba-obs-06-bounded-audit-snapshot.md): fokusirani backend Jest **18 suite passed / 1 integration suite skipped; 96 testova passed / 2 skipped**, frontend API/admin-card **5/5**, oba builda i ciljani ESLint passed; PR CI [`52538340995`](https://github.com/mudzy992/help-desk-enterprise/actions/runs/52538340995), Perf [`52538340972`](https://github.com/mudzy992/help-desk-enterprise/actions/runs/52538340972) i post-merge CI [`52547663764`](https://github.com/mudzy992/help-desk-enterprise/actions/runs/52547663764) su prošli. Lokalni puni backend `tsc --noEmit` i dalje prijavljuje tri nepovezane TS2835 import-extension dijagnostike u announcement/settings/users specovima; lokalni integration suite je skipped, ali je PR PostgreSQL + Redis integration job prošao. Nema migracije. W9.20 dispatch deploy-wait je bio skipped, pa taj run sam ne dokazuje deployment; kasniji PR #260 merge i uspješan Coolify produkcijski redeploy korisnik je potvrdio u W9.21 closeoutu.

## 8. Konfiguracija i retention

`ObservabilityConfigurationLoader` čita pet support-bundle postavki sekvencijalno. Greška se mapira u generički invalid configuration, a booleani moraju biti pravi booleani. Recent-log prozor sada mora biti cijeli broj od 1 do **1.440 minuta** (zadano 60); zasebna observability postavka persistent `RecentRequestLog` retentiona mora biti cijeli broj od 1 do **30 dana** (zadano 14). `RecentRequestLogRetentionService` čita retention setting pri pokretanju i svakih 60 sekundi, postavlja istu politiku za buffer i bazu te ne zavisi od stvaranja support bundlea.

Preostale granice:

- pet support-bundle readova nije atomarni revision snapshot;
- parent enabled i include flagovi mogu biti iz različitih revisiona (W9.24);
- stara, neefektivna `private.observability.auditRetentionDays` postavka je uklonjena; support-bundle snapshot koristi kanonsku Privacy Retention vrijednost `private.privacy.retention.auditDays`;
- kanonski `AuditLog` retention i njegov postojeći deletion executor nisu promijenjeni (zadano **0 / disabled**, minimum **365 dana**); 31-dnevni audit-export datum-opseg je zasebno ograničenje izvoza, ne politika brisanja.

Lokalni PostgreSQL integration test za `RecentRequestLog` je dodat i registrovan za CI, ali je lokalno preskočen jer `PRIVACY_IT_DATABASE_URL` nije postavljen; stvarni PostgreSQL rezultat nije potvrđen. Korisnik je izričito prihvatio nastavak i zatvaranje bez tog lokalnog DB dokaza, jer nije kritičan uslov za ovaj closeout. `BA-obs-09` je zato zatvoren odlukom vlasnika uz ovu dokaznu granicu; ne tvrdi se da je integration test izvršen ili prošao. Detalji i ostali W9.23 dokazi su u [paketu 518](../implementation/518-w923-ba-obs-09-retention-bounds-and-enforcement.md).

## 9. Arhiva i sigurnost artefakta

Pozitivno: filenames su konstante, pa nema ZIP path traversala; archive filename potiče samo iz ISO timestamp-a; response koristi `application/zip`, attachment disposition i no-store. Nema user-supplied ZIP entry names.

Nedostaje:

- SHA-256 manifest za svaki dio i cijeli bundle;
- digital signature/provenance/build SHA;
- encryption at rest/in transit beyond normal HTTPS session;
- password/public-key encryption za slanje vendoru;
- maximum compressed/uncompressed size;
- zip-bomb ratio/report za downstream consumer;
- artifact expiry/revocation jer artifact nije server-side managed;
- explicit `X-Content-Type-Options: nosniff` na ovoj ruti (global Helmet vjerovatno pokriva, ali nema contract testa);
- `Content-Length`/stream backpressure.

Direktan browser Buffer download izbjegava server-side ostatak, ali prebacuje sav exfiltration rizik na endpoint/session i lokalni uređaj administratora.

## 10. Izvještavanje o kašnjenju petlje događaja

Monitor koristi Node `monitorEventLoopDelay`, loguje p50/p95/max svakih 10 sekundi, resetuje histogram i vraća stop funkciju. Testovi pokrivaju konverziju, format, histogram i lifecycle. `timer.unref()` je ispravan.

Slabosti:

- rezultat je tekstualni log, ne typed metric sa scrape/export ugovorom;
- nema instance/build/role labela;
- reset odmah nakon log poziva može izgubiti interval ako logger baci exception;
- callback nema try/catch; logger exception može prekinuti interval callback/process behavior;
- monitor je pokrenut u API `main.ts`, ali ne i nužno u worker procesu gdje CPU-heavy jobovi nastaju;
- resolution/interval nisu validirani (0/negativne vrijednosti helper caller može poslati);
- nema startup sample suppression niti shutdown telemetry.

Ops-health naknadno može parsirati/persistirati signal, ali izvor i sink trebaju typed metric contract i outage detection.

## 11. Izvještavanje o WebSocket klijentima

Reporter čita local Socket.IO `engine.clientsCount` i periodično loguje broj. Ako `debug` postoji koristi debug nivo; production log level može ga potpuno izostaviti. Broj je per-instance, ne cluster total. Ako engine nije dostupan u trenutku starta, helper vraća no-op i nikada ne pokušava ponovo, pa kasni transport init trajno gubi metriku.

Ne validira da je broj nenegativan integer; prihvata bilo koji finite broj. Logger exception nije izolovan. Nema signal “metric source unavailable”, pa odsustvo linije izgleda kao nula/tišina. Ops-health ima zasebne Redis websocket metrike, što stvara dva djelimično preklapajuća izvora bez jednog kanonskog ugovora.

## 12. Dokazi testiranja

Pokrenuto svih pet direktnih suiteova:

```bash
cd backend
npm test -- --runInBand --runTestsByPath \
  $(find src/modules/observability -name '*.spec.ts' -print | sort)
```

Rezultat:

- **4/5 suiteova prošla**;
- **1/5 compile-blockiran**;
- **12/12 izvršenih testova prošlo**.

Compile blokada authorization compatibility suitea: generated `PrismaService` nema `group`, `$transaction`, a callback posljedično dobija implicit `any`.

Zeleni testovi pokrivaju include flagove/fajlove, osnovni config parser, event-loop helper i WebSocket reporter. Nisu pokriveni service/controller export, secret/PII redaction, full dataset size, memory/CPU, concurrency, disconnect/cancel, audit lifecycle/failure, corrupted settings revision, ZIP hash/encryption, worker event-loop monitoring ni multi-instance metrics.

## 13. Pozitivni nalazi

1. Endpoint zahtijeva session, SuperAdmin role i dedicated permission.
2. Admin sa samom permissionom nije namjeravano dovoljan.
3. Response postavlja `Cache-Control: no-store`.
4. Greške su kodirane i ne vraćaju interni exception.
5. Support bundle se može globalno isključiti.
6. Svaki osjetljivi dio ima include flag.
7. ZIP filenames su fiksni i bez path traversal ulaza.
8. Manifest navodi actor, request, vrijeme, flagove i parts.
9. Uspješna generacija zapisuje dedicated audit action.
10. Recent log buffer ima hard entry-count cap.
11. Event-loop histogram se resetuje po intervalu i uredno zatvara.
12. WebSocket reporter ima stop funkciju i ne starta timer bez izvora.
13. Četiri suitea i svih 12 izvršenih testova su zeleni.

## 14. Evidencija nalaza

| ID        | Severity | Nalaz                                                                                                 | Status   |
| --------- | -------- | ----------------------------------------------------------------------------------------------------- | -------- |
| BA-obs-01 | P1       | Globalni skup konfiguracije, audita i zapisa učitava se, serijalizuje i komprimuje u ZIP u memoriji API procesa     | zatvoreno |
| BA-obs-02 | P1       | Nema ograničenja istovremenosti, učestalosti, veličine ni trajanja; paralelni izvozi mogu iscrpiti memoriju, CPU i petlju događaja     | zatvoreno (W9.16) |
| BA-obs-03 | P1       | Nedavna evidencija i metapodaci audita izvoze se bez centralne redakcije ličnih i povjerljivih podataka | zatvoreno (W9.17; PR #255 merged; spec 64 1/1 u `52277687167` i u skupu 21/21 u `52278310244`; deploy-wait dispatcha skipped, merge-SHA izvršenje se ne tvrdi; korisnik prihvatio) |
| BA-obs-04 | P1       | Podrazumijevano uključen globalni izvoz osjetljivih podataka nema ponovnu provjeru identiteta, razlog, odobrenje, opseg ni vremensko ograničenje | zatvoreno (W9.18; PR #256 merged kao `823a1fda`; spec 64 1/1 u `52277687167` i u skupu 21/21 u `52278310244`; dispatch deploy-wait skipped, merge-SHA izvršenje se ne tvrdi; korisnik prihvatio) |
| BA-obs-05 | P2       | Snimku konfiguracije nedostaje posebna lista dozvoljenih polja i pravilo za tajne; uključuje preširok poslovni sadržaj | zatvoreno (W9.19; spec 64 uključen u accepted dispatch `52511176069` 12/12; korisnik prihvatio dnevni CI kao zelen) |
| BA-obs-06 | P2       | Izvoz obuhvata cijeli lanac audita bez ograničenja opsega/datuma/zapisa/veličine i sažetka integriteta                  | zatvoreno (W9.20; PR #259 merged kao `74536027`; PR CI `52538340995`, Perf `52538340972` i post-merge CI `52547663764` passed; spec 64 u dispatchu `52714299972` prošao 1/1 bez retryja; dnevni run `52704073539` ostaje historijski failed; v. paket 515) |
| BA-obs-07 | P2       | Audit izvoza nastaje tek nakon generisanja; ne bilježe se neuspjeli/prekinuti pokušaji ni preuzimanje | zatvoreno (W9.21; PR #260 merged kao `c7fd7774ef31e3fccc780caa2c00523ea28ddfb2`; PR CI `52732440468` uključio PostgreSQL + Redis integration; Perf `52732440519`; post-merge CI `52740686851` prošao deploy-wait; korisnik potvrdio uspješan Coolify produkcijski redeploy; spec-64 dispatch na master merge SHA-u `52744563996` prošao 1/1, retries=0, deploy-wait skipped; mapped run `52740686851` nije uključio spec 64; v. paket 516) |
| BA-obs-08 | P2       | GET pokreće skupu auditiranu operaciju i izložen je automatskom učitavanju ili napadu sličnom CSRF-u | zatvoreno (W9.22; PR #262 merge `e0518077af2877ccbba832f69cb1cfdb3410085c`; PR CI `52766055026` (PostgreSQL + Redis) i Perf `52766055321` passed; post-merge E2E `/health` potvrdio running commit `e051807` u `52771530285`; spec 64 dispatch `52775541380` prošao 1/1; korisnik potvrdio uspješan Coolify produkcijski redeploy; paket 517) |
| BA-obs-09 | P2       | Zadržavanje i period nedavnih zapisa nemaju maksimum; zadržavanje audita nije povezano, a zahtjeva se primjenjuje kasno | zatvoreno (W9.23; korisnik je prihvatio closeout bez lokalnog PostgreSQL URL-a; integration spec je registrovan za CI, ali stvarni DB prolaz nije potvrđen; paket 518) |
| BA-obs-10 | P2       | Čitanje konfiguracije ne koristi atomarni snimak jedne revizije                                                    | otvoreno |
| BA-obs-11 | P2       | ZIP-u nedostaju sažetak/potpis/šifriranje/manifest veličina po dijelu te upravljani istek i opoziv                | otvoreno |
| BA-obs-12 | P2       | Mjerenja petlje događaja i WebSocket-a su samo najbolji pokušaj kroz zapise, a ne pouzdan tipiziran ugovor mjernih pokazatelja          | otvoreno |
| BA-obs-13 | P2       | Nije dokazano da je nadzor petlje događaja aktivan u radniku; WebSocket izvještavač se trajno gasi nakon kašnjenja       | otvoreno |
| BA-obs-14 | P2       | Nema integracijskih testova servisa/kontrolera, opterećenja/istovremenosti, redakcije ni greške izvoza                | otvoreno |
| BA-obs-15 | P3       | Nedavnom zapisu nedostaje ograničenje veličine/dubine poruke, a zadržavanje međuspremnika nije garantovano po danima     | otvoreno |
| BA-obs-16 | P3       | Povratni pozivi izvještavača ne izoluju greške zapisivača, a vrijednosti opcija nisu provjerene                 | otvoreno |
| BA-obs-17 | P3       | Broj WebSocket klijenata je lokalan za instancu i dostupan samo za otklanjanje grešaka; nema ukupnog broja klastera ni stanja nedostupnosti                | otvoreno |
| BA-obs-18 | P3       | Jedan od pet skupova testova blokiran je pri prevođenju zbog generisanih Prisma/autorizacijskih tipova                            | otvoreno |

## 15. Ključne ispravke

- **01–02:** async bounded worker export, cursor streaming, hard per-part/total byte limit, lock, timeout, cancellation i backpressure.
- **03,05–06:** structured redaction, dedicated diagnostic allowlist, registry secret invariant, scoped/time-bounded audit i integrity summary.
- **04 (W9.18):** purpose-bound POST request/approval/download, svježi MFA/re-auth, razlog/opseg, obavezni nezavisni approver i kratkotrajan one-time download. **08 (W9.22, zatvoren nakon acceptancea):** GET/list/prefetch i CORS preflight su read-only; tri mutacije ostaju eksplicitni POST-i, a missing/foreign cookie Origin se odbija. PR CI/Perf su prošli; post-merge E2E check-run potvrdio je da target `/health` prijavljuje `e051807` za merge SHA prije browser runa; spec 64 je prošao 1/1 u master dispatchu `52775541380`; korisnik je potvrdio uspješan Coolify produkcijski redeploy (v. paket 517).
- **07,11:** persistent export ledger, intent/failure/ready/download/expiry audit, hashes/signature i encrypted TTL artifact.
- **09–10:** bounded atomarni config snapshot i stvarno retention enforcement.
- **12–13,16–17:** typed metrics exporter za API+worker, instance/build labels, retry source discovery i logger isolation.
- **14,18:** otključati suite i dodati controller/service/load/security integration matrice.

## 16. Početna ocjena

| Presjek                      | Težina | Ocjena |
| ---------------------------- | -----: | -----: |
| A. Arhitektura i granice     |    10% |   4,30 |
| B. API i ugovori             |    12% |   4,20 |
| C. Auth/authz/scope          |    15% |   5,20 |
| D. Poslovna pravila/stanje   |    13% |   3,80 |
| E. Podaci/Prisma/transakcije |    13% |   3,30 |
| F. Sigurnost/privatnost      |    12% |   3,10 |
| G. Async/integracije         |     8% |   3,40 |
| H. Testovi/dokazivost        |    10% |   3,60 |
| I. Operativnost/perf.        |     7% |   2,90 |
| **Ukupno**                   | **100%** | **4,08/10** |

Ponderisani rezultat je približno **4,09/10**, konzervativno zaključen na **4,08/10** zbog četiri P1 nalaza na globalnom sensitive exportu. Jaki role/permission guardovi i čisti helperi sprečavaju nižu ocjenu, ali ne kompenziraju nebounded API-process arhiviranje i nedostatak redakcije/step-upa.

## 17. Plan po fazama

### Faza 0 — sigurnosna osnova

Otključati svih pet suiteova; dodati secret/PII corpus, controller auth/step-up, size/concurrency/disconnect, audit failure i reporter lifecycle testove.

### Faza 1 — sigurnosna granica izvoza

POST intent, re-auth/MFA, reason/scope/time range, allowlist/redaction preview i persistent export ledger.

### Faza 2 — ograničeni asinhroni tok

Worker job, cursor streaming, concurrency lock, hard bytes/rows/time, cancellation, progress i memory/load gate.

### Faza 3 — životni ciklus artefakta

Encrypted TTL object, hashes/signature, one-time download, expiry/revocation i complete intent/download/failure audit.

### Faza 4 — ugovor mjernih pokazatelja

Typed metrics za API i worker, stable labels, multi-instance aggregation, reporter error isolation i source retry.

### Faza 5 — završna kontrolna tačka

Svi unit/integration/security/load testovi zeleni na finalnom SHA-u; dokazati odsustvo secreta/PII, bounded memory pod paralelnim exportom, step-up i kompletan artifact audit lifecycle.

## 18. Prihvatanje i zaključak

1. Export se ne generiše u memoriji API procesa i ima tvrde row/byte/time/concurrency limite.
2. Nijedan secret/token/cookie/password/private key niti neodobren PII ne ulazi u bundle.
3. Config i audit sadržaj su explicit allowlisted, scoped i vremenski ograničeni.
4. Export zahtijeva recent MFA/re-auth i obavezni business reason.
5. Svaki request, failure, ready, download i expiry događaj je immutable auditiran.
6. Artifact je hashiran, po potrebi šifrovan, kratkotrajan i opoziv.
7. Retention postavke imaju stvarni bounded enforcement.
8. Event-loop i WS signali su typed, pouzdani i pokrivaju API/worker/multi-instance semantiku.
9. Logger i reporter greške ne ruše aplikaciju niti tiho gase metriku.
10. Svih pet suiteova i security/load matrica prolaze.

Modul štiti endpoint jakim osnovnim RBAC-om, ali support bundle je praktično globalni forenzički export. Takav export mora imati strožu kontrolu od običnog administratorskog downloada i ne smije se graditi neograničeno u API heapu. Iskren baseline je **4,08/10**.

## 19. W9.21 closeout — `BA-obs-07`

PR [#260](https://github.com/mudzy992/help-desk-enterprise/pull/260) merged je kao [`c7fd7774ef31e3fccc780caa2c00523ea28ddfb2`](https://github.com/mudzy992/help-desk-enterprise/commit/c7fd7774ef31e3fccc780caa2c00523ea28ddfb2). Lifecycle audit sada bilježi početak prije archive readova i razdvaja failed/interrupted generation i download ishode; download-start audit je fail-closed prije streama, a uspjeh bilježi bajtove i trajanje. Terminalni reason codes su ograničeni, `INTERRUPTED` je podržan u request storeu, a raw driver/database errori nisu uključeni u audit metadata. Nema migracije.

PR CI [`52732440468`](https://github.com/mudzy992/help-desk-enterprise/actions/runs/52732440468) prošao je nakon E2E rerun-a, uključujući PostgreSQL + Redis integration; Perf [`52732440519`](https://github.com/mudzy992/help-desk-enterprise/actions/runs/52732440519) i post-merge master CI [`52740686851`](https://github.com/mudzy992/help-desk-enterprise/actions/runs/52740686851) prošli su. Post-merge CI je čekao merge SHA i njegov mapped E2E je prošao **28/28**, ali spec 64 nije bio u mapiranom skupu: selector replay nad merge diffom vraća fallback `01,02,03,15,22,54,63` zbog nepokrivenih frontend locale/audit-label putanja. Zato je spec 64 provjeren zasebno u master workflow dispatchu [`52744563996`](https://github.com/mudzy992/help-desk-enterprise/actions/runs/52744563996), `specs=64`, `retries=0`, na checkout SHA-u `c7fd7774ef31e3fccc780caa2c00523ea28ddfb2`: **1 passed / 0 failed / 0 flaky / 0 skipped**. Dispatch preflight i disposable-target attestation su prošli; dispatch deploy-wait je `skipped`, pa se ne izvodi zaseban deployment-SHA zaključak iz tog runa. Odvojeno, korisnik je potvrdio da je merge-triggered Coolify produkcijski redeploy PR-a #260 uspješno završen; post-merge CI `52740686851` prošao je merged-revision deploy-wait i E2E. Detaljna evidencija i granice su u [paketu 516](../implementation/516-w921-ba-obs-07-export-lifecycle-audit.md).

## 20. W9.22 — `BA-obs-08` (zatvoren nakon produkcijske Coolify acceptance potvrde)

`GET /support-bundle/requests` je jedini preostali support-bundle GET i služi samo za listu. W9.22 dodaje realni Nest HTTP contract test: prefetch zaglavlja ne mijenjaju taj read; GET legacy download i GET approve/download putanje vraćaju 404; CORS preflight za request/approval/download POST-e vraća 204 bez poziva command servisa. Cookie-session POST-i za sve tri komande odbijaju se sa 403 `FORBIDDEN_ORIGIN` kada Origin nedostaje ili je stran, prije handlera; configured origin prolazi. Frontend testovi potvrđuju da mount/refresh radi samo list GET, a zahtjev, odobrenje i download ostaju eksplicitni POST-i. Spec 64 poredi pending/approved stanje prije i nakon prefetch GET-a, odbijene missing/foreign Origin POST-e i finalne eksplicitne uspješne POST-e.

PR [#262](https://github.com/mudzy992/help-desk-enterprise/pull/262) je mergean kao [`e0518077af2877ccbba832f69cb1cfdb3410085c`](https://github.com/mudzy992/help-desk-enterprise/commit/e0518077af2877ccbba832f69cb1cfdb3410085c). Na finalnom PR SHA-u `9859ac5283bcca775ae3cb7ef2bbfcdd63b36ad6`, CI [`52766055026`](https://github.com/mudzy992/help-desk-enterprise/actions/runs/52766055026) (uključujući PostgreSQL + Redis integration) i Perf [`52766055321`](https://github.com/mudzy992/help-desk-enterprise/actions/runs/52766055321) su prošli. Replay PR selektora od prethodnog zelenog SHA-a `3a238fe735fbf67753a38b5a35ff96c3678e28e1` birao je samo **spec 47**, bez fallbacka; PR E2E nije izvršio spec 64.

Post-merge master CI [`52771530285`](https://github.com/mudzy992/help-desk-enterprise/actions/runs/52771530285) na merge SHA-u `e0518077af2877ccbba832f69cb1cfdb3410085c` prošao je `Wait for the merged revision to be deployed` i disposable-target attestation. E2E check-run annotation za job `163342284064` bilježi `the running commit is e051807 (1 probe(s), 1 s)`, što direktno potvrđuje commit koji je odgovorio na `/health` prije browser testa. Replay selektora nad merge diffom pokazuje fallback **`01,02,03,15,22,54,63`** zbog nepokrivenih frontend spec putanja; E2E check-run je dao **28/28**, ali bez speca 64. Zato se taj broj ne navodi kao W9.22 browser acceptance.

Zaseban master dispatch [`52775541380`](https://github.com/mudzy992/help-desk-enterprise/actions/runs/52775541380): `headSha` je tačno merge SHA `e0518077af2877ccbba832f69cb1cfdb3410085c`, ulaz `specs=64`, `retries=0`, disposable-target attestation je prošao, a spec 64 je prošao **1/1** (`0 failed / 0 flaky / 0 skipped`). Dispatch sam nema deploy-wait; merge-SHA dokaz je prethodni push run, čiji E2E check-run annotation eksplicitno navodi running commit `e051807`.

Lokalno su prošli backend HTTP/controller/service/session fokus **4 suitea / 32 testa**, cijeli observability unit fokus **14 suiteova / 85 passed** (lokalni PostgreSQL/Redis integration: **4 suitea / 6 skipped**), frontend **2 fajla / 7 testova**, oba builda/lint, E2E typecheck/helpers **61/61**, wiring **99/645**, traceability **700/700** + tests **24/24**, te Docs guard/tests **32/8/10; 9/9**. Nema Prisma promjene ni migracije.

`BA-obs-08` je **zatvoren**: korisnik je eksplicitno potvrdio uspješan Coolify produkcijski redeploy za merge SHA `e0518077af2877ccbba832f69cb1cfdb3410085c`; post-merge E2E target je kroz `/health` direktno prijavio `e051807`, a targeted spec 64 prošao je 1/1 na istom master SHA-u. Nema migracije. W9.23 (`BA-obs-09`) je zatvoren odlukom korisnika uz zabilježenu granicu da lokalni PostgreSQL test nije izvršen i da se live DB prolaz ne tvrdi; W9.24 (`BA-obs-10`) je naredni paket.

## 21. W9.23 — `BA-obs-09` (zatvoreno odlukom korisnika; PostgreSQL dokaz nije potvrđen)

W9.23 primjenjuje vlasnički odobrene granice: `RecentRequestLog` zadržavanje je **1–30 dana** (zadano 14), a support-bundle recent-log prozor **1–1.440 minuta / najviše 24 sata** (zadano 60). Parser konfiguracije odbija vrijednost iznad 1.440; setting definicije odbijaju i granice izvan `[1, 30]` i `[1, 1.440]`. Request path računa `since` iz validirane konfiguracije, a novi test potvrđuje da 24-satna granica stiže do `RecentRequestLogStore.streamSince` kao tačan cutoff.

`RecentRequestLogRetentionService` čita persistent retention setting pri application bootstrapu i svakih 60 sekundi. Validna vrijednost istovremeno ažurira procesni `RecentRequestLogBuffer` i DB store. `RecentRequestLogStore.applyRetentionDays` odmah pokreće isteklih/prekomjernih redova pruning; support-bundle generation više ne postavlja retention niti je preduslov za čišćenje. Neispravna spremljena vrijednost se ograničava na siguran default od 14 dana; nedostupan setting-store čuva posljednju primijenjenu politiku i pokušava ponovo na sljedećem refreshu.

Neefektivni duplikat `private.observability.auditRetentionDays` uklonjen je iz setting ključeva, registry definicija i support-bundle konfiguracijskog loadera. Snapshot sada izlaže kanonski `private.privacy.retention.auditDays`. `AuditLog` purge executor i deletion politika nisu promijenjeni: default je 0/disabled, minimum 365 dana. W9.20 audit-export limit od 31 uključivog datuma ostaje samo date-range granica izvoza, ne retention politika. Nema Prisma sheme ni migracije.

Lokalni fokusirani Jest prolaz: **32 suite / 168 testova passed**, **5 integration suiteova / 8 testova skipped**. `npm run build`, `npm run lint` (`eslint --max-warnings=0`) i `wiring:check` (**99 controllera / 645 ruta**) prošli su. `npm run audit:traceability` je **700/700** (505 zatvoreno / 195 otvoreno), guard tests su **24/24**, Docs-content **32 stranice / 8 prevoda / 10 provjera**, a frontend `i18n:check` potvrđuje **9.642 ključa / bs-en parity**; ciljano formatiranje oba locale fajla prošlo je Prettier provjeru. `recent-request-log.store.integration.spec.ts` sadrži PostgreSQL test koji upisuje 31-dnevni i 29-dnevni red i poziva `applyRetentionDays(30)` bez support-bundle zahtjeva; suite je registrovan u isolated CI runneru (integration harness **39/39**), ali je lokalno skipped jer `PRIVACY_IT_DATABASE_URL` nije postavljen. Korisnik je izričito prihvatio zatvaranje bez lokalnog DB testa; stvarni PostgreSQL prolaz nije potvrđen i nije ovdje tvrdnja. Playwright discovery je uspješno naveo jedan test za spec 64, ali browser E2E nije pokrenut lokalno bez E2E env konfiguracije i attested disposable targeta. `BA-obs-09` je zatvoren po toj owner-approved acceptance odluci. Potpuni paketni trag je u [implementacijskom paketu 518](../implementation/518-w923-ba-obs-09-retention-bounds-and-enforcement.md).
