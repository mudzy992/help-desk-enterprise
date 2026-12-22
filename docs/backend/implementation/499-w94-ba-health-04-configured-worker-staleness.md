# W9.4 — BA-health-04: konfigurisani prag zastarjelosti worker heartbeat-a

**Paket:** W9.4 — `BA-health-04` (P2)<br>
**Status:** implementacija i lokalna provjera završene; formalni PR CI acceptance je na čekanju, zato nalaz ostaje otvoren<br>
**Testani kod:** radni diff na grani; nema zasebnog commit SHA-a za W9.4<br>
**CI:** nije pokrenut za ovaj radni diff; historijski W9.3 runovi nisu dokaz za W9.4<br>
**DB migracije:** nema

## Closeout izvještaj

**Nalaz:** `/health/worker` i worker health CLI su koristili fiksni prag od 120 s, pa su mogli odstupati od operatorske postavke `private.ops.thresholds.workerHeartbeatStaleSeconds`.

**Promjena:** jedan registry ključ/default/range i resolver sada hrane oba čitaoca preko Redis ključa `ops:thresholds:worker-heartbeat-stale-seconds`. PostgreSQL ostaje izvor istine; Redis je best-effort ogledalo. CLI ostaje `database: false`.

**Dokaz:** raniji fokusirani health/settings/CLI skup **6/6 suiteova, 52/52 testa** i prošireni skup **61 suite, 394 testa passed** prethode supply-chain lockfile promjeni. Nakon nje trenutni lokalni kod prolazi health/CLI **4 suitea / 46 testova**, settings **3 suitea / 21 test**, inbound-email **47/47** (uključujući HTML-only pretvaranje kroz popravljeni parser stack), `npm ci --no-audit --no-fund`, `nest build`, puni backend ESLint, `wiring:check` (**99 controllera / 642 rute**), wiring Jest (**5 suiteova / 14 testova**), CLI safety check/test (**19 komandi / 27 klasifikovanih fajlova; 16/16 testova**), integration-harness guard (**30/30**), traceability (**700/700; 485 zatvoreno / 215 otvoreno; 24/24 testova**) i docs-content provjere (**32 stranice / 8 prevoda / 10 provjera; 9/9 testova**). Settings integration spec se lokalno kompajlira i registruje, ali je **1 skipped** jer `PRIVACY_IT_DATABASE_URL`, `DATABASE_URL` i `REDIS_HOST` nisu postavljeni.

**CI:** master run `51166573744` na merge SHA-u `693e6dac8d8cdcda522e05b76be6c6b6b9b84f8d` pao je samo na `Audit production dependencies (high/critical gate)`; backend build/test i mapirani E2E critical flows su prošli, a PostgreSQL + Redis integration je bio skipped. To je baseline prije trenutnog diff-a. Nakon ciljane dependency remediation lokalni `npm audit --omit=dev --audit-level=high` izlazi s kodom 0 i prijavljuje **0 high / 0 critical**; preostala su **2 moderate** BullMQ/cron-parser advisories. Nije pokrenut PR CI niti zaseban E2E dispatch za trenutni diff. Ovo je lokalni dokaz, ne CI acceptance.

**Docs:** audit 39 §7, W9.0 handoff/status, W9.2/W9.3 closeouti i ledger su usklađeni. `BA-health-04` namjerno ostaje `otvoreno` u audit source/generated registry dok se ne dobije zeleni PR CI dokaz.

**Rizik:** bez Redis ogledala CLI i HTTP čitaoci koriste registry default od 120 s; neispravan/out-of-range mirror takođe pada nazad na default. Redis write pri settings spremanju je best-effort; DB read greška pri periodičnoj sinhronizaciji čuva postojeću mirror vrijednost. Direktne DB promjene mimo `SettingsService` mogu se odraziti na mirror pri narednom refreshu (60 s). W9.3 formula za future-skew je takođe izražena u radnom diffu kao polovina writer cadence-a (10.000/2 = 5.000 ms); njen historijski CI je bio na ranije mergeanom SHA-u, a trenutna formula ima samo lokalni test/build dokaz.

**Sljedeći paket:** nakon CI acceptancea zatvoriti W9.4; zatim **W9.5 — `BA-health-05` (P2)**, setup-gate exemption i ponašanje worker probe-a tokom početnog podešavanja/DB outage-a.

## Ugovor konfiguracije i izvora istine

- Registry postavka: `private.ops.thresholds.workerHeartbeatStaleSeconds`.
- Default: **120 s**; prihvaćeni konfiguracioni raspon: **30–900 s**. Ove vrijednosti su dijeljene konstante, ne lokalne kopije u health i CLI kodu.
- Resolver prihvata integer broj ili cijeli broj kodiran kao string; nedostajući, malformed, neinteger ili out-of-range podatak koristi default. Operator UI/registry validacija i oba čitaoca koriste isti izvor granica.
- Redis mirror: `ops:thresholds:worker-heartbeat-stale-seconds` (sa uobičajenim Redis key prefix-om klijenta).
- Uspješan `SettingsService` commit ogledala replace/clear/reset nakon PostgreSQL transakcije. Pad Redis `SET` ne poništava DB commit. `WorkerHeartbeatStaleThresholdCacheService` učitava vrijednost pri startu i osvježava je svakih 60 s; ako DB read ne uspije, ne prepisuje prethodnu mirror vrijednost.
- `/health/worker` dobija heartbeat i threshold jednim Redis `MGET`; CLI jednim troključnim `MGET` dobija heartbeat, lifecycle i threshold. Nema DB čitanja u CLI putanji, a manifest i dalje klasifikuje komandu kao `database: false` (manifest verzija 2).
- Odsustvo postavke u Redis-u ne čini healthcheck zavisnim od PostgreSQL-a: HTTP/CLI primjenjuju registry default. Redis je projekcija operativne vrijednosti radi DB-free čitalaca, a ne autoritativno spremište.
- Heartbeat writer cadence (**10 s**), integration-queue status stale prag (**20 s**) i Redis heartbeat TTL (**3.600 s**) ostaju nepromijenjeni i odvojeni od konfigurabilnog ops praga.

## Testni ugovor

- Registry contract test potvrđuje da setting key, default, minimum, maksimum i stabilni Redis mirror key dijele jedan izvor.
- `/health/worker` i CLI testovi zasebno provjeravaju configured minimum (**30 s**) i maksimum (**900 s**) na tačnoj millisecond granici, kao i `+1 ms` iza granice.
- Oba čitaoca provjeravaju isti Redis key; nedostajući mirror koristi 120 s default.
- Settings cluster test potvrđuje mirror write nakon DB-backed settings promjene i da Redis `SET` greška ne sprečava uspješnu promjenu autoritativne vrijednosti.
- Cache-service testovi provjeravaju startup/periodic refresh, očuvanje posljednje mirror vrijednosti pri DB read grešci i izostanak DB čitanja kada Redis klijent nije dostupan.
- CLI safety manifest check potvrđuje da `worker-health` ostaje DB-free.

## CI i integracijska ograničenja

Master baseline `51166573744` nije PR acceptance za trenutni diff. Postojeći W9.3 CI/Perf runovi (`51146879757`, `51146879750`) ostaju validni samo za SHA `b3f76b3`; ne dokazuju W9.4 niti lokalni future-skew refactor. Nije pokrenut zaseban E2E dispatch. Disposable PostgreSQL/Redis acceptance mora se potvrditi u PR CI-ju prije formalnog zatvaranja `BA-health-04`.

## Remedijacija CI production audit gate-a

Run `51166573744` prijavio je četiri high advisories kroz `mailparser → html-to-text → htmlparser2@10.1.0 → domutils@3.2.2`. Lockfile override-i koriste popravljene `htmlparser2@12.0.0` i `domutils@4.1.2`; dodatno je BullMQ-ov `semver` override-an na kompatibilni patch `7.8.6`. Parser API prolazi testove i za sirovu RFC 5322 poruku i za HTML-only poruku. Pošto novi parser stack objavljuje ESM-only pakete, backend engine minimum je podignut na Node `>=22.12.0` (Node 22 native `require(ESM)`), a Jest transpiliše samo navedeni ESM DOM dependency stack.

Namjerno nije primijenjen `npm audit fix --force`: preporuke vode na breaking `bullmq@6.9.0` i `mailparser@0.6.2`; instalirani `@nestjs/bullmq@11` podržava BullMQ do v5. Production high/critical gate sada prolazi lokalno. Preostala su dva **moderate** nalaza za BullMQ 5 i njegov tačno pinovani `cron-parser@4.9.0`; audit ih ne blokira na `--audit-level=high`. Njihovo uklanjanje zahtijeva zasebnu BullMQ major migraciju i nije dio ovog remediation scope-a.
