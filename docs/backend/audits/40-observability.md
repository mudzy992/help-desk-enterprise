# Pozadinski audit 40 — `observability`

**Status:** audit završen  
**Datum:** 2026-10-23  
**Rizik modula:** visok  
**Baseline ocjena:** **4,08/10**  
**Nalazi:** 4 P1, 10 P2, 4 P3

## 1. Izvršni sažetak

`observability` ima dvije različite odgovornosti: veoma osjetljiv Support Bundle export i dva periodična log-based metrics helpera za event-loop lag i broj WebSocket klijenata. Support bundle može sadržati kompletnu konfiguracijsku sliku, cijeli audit chain i do 50.000 recent log zapisa, upakovane u ZIP i vraćene SuperAdminu sa posebnom permission provjerom. Modul ima no-store header, neutralne greške, manifest, feature/include flagove i post-success audit. Event-loop i WebSocket helperi imaju čiste stop funkcije i direktne unit testove.

Baseline je **4,08/10**. Četiri P1 nalaza proizlaze iz kombinacije osjetljivosti i neograničenog synchronous request workflowa. Cijeli audit chain, veliki configuration graph, recent logovi, JSON stringovi, JSZip struktura i finalni ZIP istovremeno se drže u memoriji; nema row/byte limita, streaminga, joba, timeouta, concurrency locka ni rate limita. Više paralelnih SuperAdmin requestova može izazvati memory/CPU/event-loop incident.

Prije W9.17 recent logs su bez centralne redakcije čuvali i izvozili proizvoljne logger poruke. Logger hvata string, `Error.message` ili JSON objekat iz svih modula; repo već sadrži logove sa transportnim greškama, adresama, identifikatorima i provider odgovorima. Audit export je također izlagao proizvoljne metadata vrijednosti. W9.17 sada dodaje heuristički export-time filter za recent log `context`/`message`/`requestId` i audit JSON/CSV/snapshot redove; lokalni regresijski skup prolazi. Originalni kodni head PR-a #255 prošao je CI/PG+Redis i Perf; dokumentacijski follow-up checkpointi `c19a580` i `fb831bf` prošli su CI/Perf nakon rerunova, a najnoviji checkpoint `19fb349` prošao je CI/PG+Redis i Perf na attemptu 1. Na `c19a580` se nije ponovio prvi PostgreSQL integration pad; na `fb831bf` se nije ponovio prvi E2E timeout povezan sa GitHub-runner health probeom tokom speca 63. Oba root causea ostaju neutvrđena; workflow upozorava da runner probe nije dokaz dostupnosti iz korisničkih mreža. Najnoviji PR E2E critical-flow smoke nije deploy-gated spec 64; deploy-wait je preskočen u PR kontekstu. Deploy-gated spec 64 ostaje pending.

Configuration snapshot i dalje koristi široki config-versioning snapshot, uključujući privatne postavke, routing/SLA/catalog/forms, response template bodies i organizacijske reference. Taj collector nema eksplicitni registry-driven `isSecret` filter na ovoj export granici; oslanja se na trenutnu semantiku `getPrivateSettings()` i raniju klasifikaciju. Nova pogrešno klasifikovana ili buduća sensitive postavka automatski može ući u bundle. Za ovako širok export nedostaju explicit allowlist, redaction report i automated “no secret key/value” invariant.

Bundle je omogućen po defaultu sa sva tri osjetljiva dijela uključena. Jedan postojeći session SuperAdmina može bez password/MFA step-upa, razloga/ticket reference ili two-person approvala pokrenuti one-click GET download globalnog security/audit/config skupa. Permission i role zaštita su dobre, ali nisu dovoljne za enterprise break-glass export.

Na baselineu nije bilo service/controller integration testa, size/concurrency/load testa, PII/secret redaction testa, interrupted downloada ni audit-failure scenarija. W9.15/W9.16 su od tada dodali ograničenu/streaming arhivu i admission granice; W9.17 je dodao ciljane canary regresije. Originalni kodni head prošao je CI/PG+Redis i Perf. Dokumentacijski checkpoint `c19a580` prošao je Perf i CI na attemptu 2 nakon jednog neponovljenog `health-controller.integration.spec.ts` integration pada (166/167 suiteova; root cause nepoznat). Checkpoint `fb831bf` također je prošao CI i Perf na attemptu 2 nakon E2E attempt-1 timeouta u specu 63, u intervalu kad GitHub-runner health probe nije dobio HTTP odgovor; workflow ga je označio kao mogući `stack-suspect` i napomenuo da to ne dokazuje stanje s korisničkih mreža. Ni za ovaj događaj root cause nije utvrđen. Najnoviji PR-head checkpoint `19fb349` prošao je CI [`52012210720`](https://github.com/mudzy992/help-desk-enterprise/actions/runs/52012210720) i Perf [`52012210722`](https://github.com/mudzy992/help-desk-enterprise/actions/runs/52012210722) na attemptu 1, uključujući PostgreSQL + Redis integration i E2E critical-flow smoke; PR deploy-wait korak je `skipped`, pa to nije spec-64 acceptance. Zatvaranje `BA-obs-03` i dalje zahtijeva deploy-gated spec-64 prolaz na merged revisionu.

## 2. Opseg i inventar

- 14 produkcijskih TypeScript fajlova;
- 5 direktnih specova;
- 657 direktno izmjerenih produkcijskih LOC (registar navodi 671);
- 1 controller, 1 support bundle servis, configuration loader i helpers;
- 1 SuperAdmin download endpoint;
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

To je snažnija zaštita od obične permission provjere. Compatibility spec namjerava dokazati da Admin sa permissionom ne prolazi, a lokalni SuperAdmin prolazi i aktivira bypass audit. Ipak suite trenutno ne kompilira zbog generated Prisma tipova.

Support bundle je mnogo osjetljiviji od standardnog read endpointa. Ne postoji:

- recent-auth/password/MFA step-up;
- obavezni reason, incident/ticket ID ili recipient purpose;
- approval/four-eyes opcija;
- export scope/time range izbor;
- per-user/per-tenant cooldown;
- active-session revocation recheck izvan standardnog guarda;
- watermark u svim fajlovima;
- download confirmation sa procjenom sadržaja/veličine.

Endpoint koristi GET za skupu auditiranu export operaciju. GET olakšava browser prefetch, link scanner i CSRF-style top-level trigger. Napadač ne može pročitati cross-origin odgovor bez dodatne slabosti, ali može aktivirati skupu operaciju u sessionu žrtve. Export treba biti POST command sa CSRF/origin zaštitom, step-up tokenom i asinhronim job ID-em; zasebni jednokratni GET služi samo za preuzimanje već pripremljenog artefakta.

## 4. Neograničena generacija u API procesu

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

Nema distributed/single-instance locka, concurrency semafora, request timeouta ni rate limita. Dva taba istog SuperAdmina ili kompromitovan session multipliciraju potrošnju. HTTP disconnect ne prekida DB/serialization/compression work.

Ovo treba premjestiti u bounded worker job sa jednom aktivnom generacijom po tenant/deploymentu, cursor streamovima, per-part/total byte limitima, abortom, progressom, encrypted object storageom, kratkim TTL-om i jednokratnim preuzimanjem. API proces ne smije kompresovati globalni dataset u memoriji.

### Napredak W9.15 (paket prihvaćen; zatvoren je samo `BA-obs-01`)

W9.15 zamjenjuje in-memory ZIP `Buffer` putanju sa `archiver` izlazom u privatni privremeni fajl i streamanim HTTP odgovorom. Snimak konfiguracije, audit export i recent-log zapisi čitaju se kroz ograničene stranice; čitanja konfiguracije/kataloga/audita/zapisa koriste `RepeatableRead` transakciju, a prekid/greška uništava djelimičnu arhivu i pokreće cleanup. Sintetički test sa 6.000 usluga provjerava stranice do 128 redova, potpun JSON izlaz i catalog hash; arhiva se vraća kao `Readable`, ne kao `Buffer`.

Nakon remote reconciliation, Faza 0 je ponovo pregledana: dnevni full CI `51746500559` i post-merge master CI nakon W9.14 `51768141535` bili su zeleni. Lokalno su prošli build, lint, wiring (`99 controllera / 642 ruta`), traceability (`700/700`), fokusirana safety matrica (**10 suiteova / 30 testova**) i integration-harness guard (**35/35**). Final-head PR CI [`51790628598`](https://github.com/mudzy992/help-desk-enterprise/actions/runs/51790628598), attempt 2 na SHA-u `d27c8c277d9c835573a65cd6acecb04b4b0926b7`, prošao je; real PostgreSQL + Redis job `160124603679` izvršio je registrovani acceptance spec sa 6.000 stvarnih katalog redova. Perf [`51790628590`](https://github.com/mudzy992/help-desk-enterprise/actions/runs/51790628590) prošao je sve pragove. PR #250 je mergean kao `5f47a16b9611c770fd34186e8f8f9262c7be792e`; post-merge master CI [`51798622189`](https://github.com/mudzy992/help-desk-enterprise/actions/runs/51798622189) je prošao, uključujući E2E critical flows `160139776754` i CI gate `160143884439`. Post-merge PostgreSQL + Redis job `160136481810` je skipped po push change-scopeu; PR job je acceptance dokaz. Prvi PR CI pokušaj pao je u `health-controller.integration.spec.ts`, ali dostavljeni log/artifact nije bio dostupan za utvrđivanje root causea; failed-jobs rerun je prošao i prvi pad ostaje neobjašnjen.

`BA-obs-01` je zatvoren samo za bounded generation opseg ovog paketa. Spool koristi deployment `tmpdir` i zato zavisi od filesystem-backed prostora; ova izmjena ne dokazuje limit disk-kapaciteta ni mjerenje production RSS-a i ne zatvara concurrency/size/time kontrole iz `BA-obs-02`. `BA-obs-02`–`BA-obs-18` i audit 40 §18 ostaju otvoreni/izvan W9.15 acceptancea; detalji i testne granice su u [paketu 510](../implementation/510-w915-ba-obs-01-bounded-support-bundle.md).

### W9.16 (`BA-obs-02`; zatvoreno nakon mergea i post-merge spec-64 dokaza)

Faza 0 je završena. PR #252 je implementirao deployment-wide Redis admission/lease, deployment cooldown i per-actor window, source/archive byte caps, monotoni deadline i abort cleanup; final-head CI [`51838667157`](https://github.com/mudzy992/help-desk-enterprise/actions/runs/51838667157) (uključujući PostgreSQL + Redis integration) i Perf [`51838667151`](https://github.com/mudzy992/help-desk-enterprise/actions/runs/51838667151) su prošli. PR #252 je mergean kao `269451dc077c23d0feb6b4d9d213ebfa93859d45`.

Prvi targeted post-merge dispatch [`51849959789`](https://github.com/mudzy992/help-desk-enterprise/actions/runs/51849959789) pao je na HTTP 429 jer spec 64 je koristio dijeljenog SuperAdmina. Tačan root cause incidenta nije potvrđen i produkcijska admission politika nije mijenjana. Test-only PR #253 (`c43c5fb9c90bb2d3fc630092902c70b3d7f27922`) dodao je run-scoped disposable ADMIN: test ga kreira sa OU scopeom, mijenja privremenu lozinku, promoviše u SUPER_ADMIN, koristi za bundle/recent-request-log asercije i uklanja u cleanupu. PR #253 CI [`51852778339`](https://github.com/mudzy992/help-desk-enterprise/actions/runs/51852778339), Perf [`51852778369`](https://github.com/mudzy992/help-desk-enterprise/actions/runs/51852778369) i targeted E2E [`51852792460`](https://github.com/mudzy992/help-desk-enterprise/actions/runs/51852792460) prošli su; spec 64 je **1 passed / 0 failed / 0 flaky / 0 skipped**. PR #253 je mergean kao `9b8552ff512c374ec0aacca86e90dc4d7f90327a`.

Post-merge master CI [`51856096570`](https://github.com/mudzy992/help-desk-enterprise/actions/runs/51856096570) potvrdio je deploy-wait korak za merged revision prije E2E-a, a spec 64 je prošao **1/1**; E2E critical flows i CI gate su zeleni. Dodatni targeted post-merge dispatch [`51857318940`](https://github.com/mudzy992/help-desk-enterprise/actions/runs/51857318940) prošao je spec 64 **1/1** (dispatch sam po sebi nije deployment attestation). Lokalni real-Redis cross-replica acceptance je **2/2** preko dva odvojena klijenta, a focused observability run je **8 suiteova / 31 test**; PR #252 integration job je acceptance za stvarni PostgreSQL + Redis. Ovim se zatvara samo `BA-obs-02`; produkcijski admission limiti nisu mijenjani. `tmpdir` kapacitet, production RSS i crash-stale artefakti ostaju deployment granice; `BA-obs-03`–`BA-obs-18` i Audit 40 §18 nisu dio ovog paketa. Detalji: [paket 511](../implementation/511-w916-ba-obs-02-bounded-support-bundle-admission.md).

### W9.17 (`BA-obs-03`; tested PR head `19fb349` CI/Perf passed, deploy-gated spec 64 pending)

W9.17 dodaje zajednički export-time redakcijski helper i poziva ga na obje granice serijalizacije: support-bundle recent logovi prolaze kroz JSONL serializer prije `JSON.stringify`, a audit JSON/CSV redovi kroz isti helper prije JSON/CSV pretvaranja (uključujući snapshot stream). Obuhvaćeni su normalizovani nazivi osjetljivih polja, tajne, direktni identifikatori i uobičajeni PII oblici u tekstu; `requestId`, `actorUserId`, `entityId` i `organizationalUnitId` u audit redu eksplicitno su u opsegu i rediguju se. Opaque audit record `id`, vremenska oznaka, akcija/tip i chain hash polja ostaju radi strukture. Redakcija ne mijenja pohranjene audit redove ni hash chain.

Canary regresije pokrivaju email, telefon, IP, bearer/password vrijednosti, body/payload i top-level audit identifikatore; JSON/CSV row i kompletni exporti ne sadrže sirove canary vrijednosti. Redakcija ostaje heuristička za slobodan tekst, nije allowlista za cijeli bundle i ne mijenja config snapshot. Lokalno ciljano: **3 suitea / 8 testova**; prošireni helper/serializer/archive/service/snapshot regression: **6 suiteova / 23 testa**. Širi observability/audit-log/logging skup je **35 suiteova / 166 testova passed**; 4 DB/Redis integration suitea (**7 testova**) su skipped bez `PRIVACY_IT_DATABASE_URL`/`REDIS_HOST`, pa nisu acceptance. Offline E2E helper suite **59/59** i E2E TypeScript check prošli su. Lokalni spec-64 pokušaj je blokiran u global setupu (`STACK_UNAVAILABLE` prije test bodyja) jer nema disposable/attested targeta. Originalni kodni head `ed4d79b04a052ecc9d260390770f733e1d0cadb7` prošao je CI [`51993173887`](https://github.com/mudzy992/help-desk-enterprise/actions/runs/51993173887) (uključujući PostgreSQL + Redis) i Perf [`51993173942`](https://github.com/mudzy992/help-desk-enterprise/actions/runs/51993173942). Dokumentacijski follow-up head `c19a58051c5fdc3b9f3bb77b21a5b0f10515b650` ima Perf [`52000523622`](https://github.com/mudzy992/help-desk-enterprise/actions/runs/52000523622) `success`, ali CI [`52000523630`](https://github.com/mudzy992/help-desk-enterprise/actions/runs/52000523630) attempt 1 `failure`: backend, frontend, container/supply-chain, Docs i E2E critical flows `160782929604` su passed; PostgreSQL + Redis integration `160779550755` pao je u `health-controller.integration.spec.ts` nakon 166/167 suiteova, a CI gate `160788729331` je pao. Root cause nije utvrđen; ne pripisuje se W9.17 ni okolini bez dokaza. Isti run attempt 2 je prošao PostgreSQL + Redis integration job `160789469369` i CI gate `160799940637`, pa prvi pad nije ponovljen. Naredni statusni checkpoint `fb831bfbf265a1b3e10b9789c10748c145e29c83` prošao je Perf [`52007208288`](https://github.com/mudzy992/help-desk-enterprise/actions/runs/52007208288) i CI [`52007208285`](https://github.com/mudzy992/help-desk-enterprise/actions/runs/52007208285) na attemptu 2. Attempt 1 E2E critical flows `160803320456` imao je 27 passed / 1 failed: `63-groups-ou-lifecycle.spec.ts:82` timeoutao je nakon 90s, dok je runner health probe za `api.desk.ba101.top/health` timeoutao nakon 10s; workflow označio je mogući `stack-suspect` i upozorio da probe ne dokazuje stanje iz korisničkih mreža. Attempt 2 E2E job `160812016293` i CI gate `160815992988` prošli su; root cause nije utvrđen. Najnoviji checkpoint `19fb3492436f9782de1b051b8205cbecf6fcca16` prošao je CI [`52012210720`](https://github.com/mudzy992/help-desk-enterprise/actions/runs/52012210720) i Perf [`52012210722`](https://github.com/mudzy992/help-desk-enterprise/actions/runs/52012210722) na attemptu 1, uključujući PostgreSQL + Redis integration, Docs guard, E2E critical flows i CI gate; PR deploy-wait korak je bio `skipped`. Taj PR-head smoke nije deploy-gated spec 64; spec 64 ostaje pending do post-merge runa koji potvrdi deployed SHA. `BA-obs-03` zato ostaje otvoren. Detalji i preostale granice su u [paketu 512](../implementation/512-w917-ba-obs-03-support-export-redaction.md).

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

`requestLogRetentionDays` nije stvarna persistent retention politika: buffer ima hard count 50.000, process restart sve briše, a setting se primjenjuje tek kada neko generiše bundle. Do tada ostaje startup default 14 dana. Na prometnom sistemu 50.000 entries može predstavljati minute, a na tihom dane; opis settinga je obmanjujući.

## 6. Audit export privatnost i integritet

Support bundle audit dio je od W9.15 bounded recent snapshot, maksimalno **5.000** redova, bez OU scopea ili date-window izbora. SuperAdmin scope je globalan, ali privacy minimization i dalje zahtijeva purpose/time range. Audit metadata potiče iz svih modula i može sadržati identifikatore, prije/poslije vrijednosti i poslovni kontekst.

W9.17 veže support-bundle snapshot stream i standardni JSON/CSV export za isti export-row serializer, koji prije serijalizacije rediguje poznate osjetljive metadata vrijednosti i top-level actor/entity/OU/request identifikatore. Pohranjeni audit redovi i hash chain ostaju nepromijenjeni. Audit chain se i dalje ne verificira prije uključivanja, manifest ne navodi chain checkpoint/hash status, a sanitizovani red nije dovoljan za nezavisno ponovno računanje hash-a iz izvornog metadata sadržaja. Primatelj zato ne može potvrditi da je izvezeni excerpt potpun ili tamper-evident.

Export action audit se piše tek nakon kompletne ZIP izgradnje. Ako generation padne, memorija nestane, klijent prekine ili audit insert padne, nema attempt/failure evidencije. Ako audit insert padne, archive se ne vraća, ali skupi sensitive read se već dogodio. Potrebni su immutable export intent prije čitanja, status lifecycle (`REQUESTED/RUNNING/READY/DOWNLOADED/FAILED/EXPIRED`), counts/hashes i download audit.

## 7. Granica tajni u snimku konfiguracije

`collectConfigSnapshot()` spaja public i private settings i dodaje routing, calendars, SLA, services, form versions, OUs, groups, global response template bodies i playbooks. To je operativno korisno, ali mnogo šire od minimalne dijagnostike.

Portable config export u drugom dijelu sistema eksplicitno koristi registry `isSecret` callback. Support bundle collector nema takav callback ni assertion. Čak i ako `getPrivateSettings()` danas isključuje `secret` visibility, sigurnost zavisi od ispravne klasifikacije svake sadašnje i buduće postavke. Nema testa koji iterira registry i dokazuje da nijedan secret key/value/private key/certificate/token nije u outputu.

Potreban je dedicated diagnostic snapshot schema, default-deny field allowlist i registry-driven secret exclusion. Environment-bound IDs/URLs, response template bodies i form content trebaju biti zasebni opt-in dijelovi sa previewom. Bundle manifest treba navesti redacted keys/categories, ne samo filenames.

## 8. Konfiguracija i retention

Configuration loader čita sedam settinga sekvencijalno. Greška se mapira u generički invalid configuration, što ne curi detalje. Booleani moraju biti pravi booleani, što je fail-closed. Numeric vrijednosti imaju samo positive integer provjeru; nema maksimuma.

Posljedice:

- `recentLogsMinutes` može biti ekstremno velik;
- retention days mogu biti ekstremni i uzrokovati neočekivanu memorijsku/DB politiku;
- sedam readova nije atomarni revision snapshot;
- parent enabled i include flagovi mogu biti iz različitih revisiona;
- `auditRetentionDays` se učitava, ali support bundle ga ne koristi;
- u pregledanom modulu nema enforcementa audit retention settinga;
- request log retention setting se primjenjuje side-effectom tek tokom exporta.

Settings trebaju imati maksimalne granice, atomarni snapshot/revision i zaseban startup listener za buffer policy. Audit retention mora imati stvarni scheduled purge/legal-hold model ili setting treba ukloniti/preimenovati.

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
| BA-obs-03 | P1       | Nedavna evidencija i metapodaci audita izvoze se bez centralne redakcije ličnih i povjerljivih podataka                         | otvoreno (19fb349 CI/Perf passed na attemptu 1; deploy-gated spec 64 pending) |
| BA-obs-04 | P1       | Podrazumijevano uključen globalni izvoz osjetljivih podataka nema ponovnu provjeru identiteta, razlog, odobrenje, opseg ni vremensko ograničenje | otvoreno |
| BA-obs-05 | P2       | Snimku konfiguracije nedostaje posebna lista dozvoljenih polja i pravilo za tajne; uključuje preširok poslovni sadržaj | otvoreno |
| BA-obs-06 | P2       | Izvoz obuhvata cijeli lanac audita bez ograničenja opsega/datuma/zapisa/veličine i sažetka integriteta                  | otvoreno |
| BA-obs-07 | P2       | Audit izvoza nastaje tek nakon generisanja; ne bilježe se neuspjeli/prekinuti pokušaji ni preuzimanje | otvoreno |
| BA-obs-08 | P2       | GET pokreće skupu auditiranu operaciju i izložen je automatskom učitavanju ili napadu sličnom CSRF-u             | otvoreno |
| BA-obs-09 | P2       | Zadržavanje i period nedavnih zapisa nemaju maksimum; zadržavanje audita nije povezano, a zahtjeva se primjenjuje kasno | otvoreno |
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
- **04,08:** POST command, MFA/re-auth step-up, reason/ticket, optional four-eyes i short-lived one-time download.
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
