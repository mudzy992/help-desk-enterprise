# W9.19 — `BA-obs-05` (P2): default-deny diagnostic config snapshot

**Datum:** 2026-10-29

**Stanje:** `BA-obs-05` je **zatvoren** nakon korisničkog prihvatanja zelenog dnevnog CI-ja. Dispatch [`52511176069`](https://github.com/mudzy992/help-desk-enterprise/actions/runs/52511176069) prošao je odabrane specove **56, 57, 58, 59, 60, 63 i 64 — 12/12**, uključujući spec 64. Dodatni E2E rerun nije pokrenut. U tadašnjem PR checkpointu `52312103075` E2E critical-flows smoke prošao je **28/28** uz disposable-target attestation, ali je deploy-wait bio `skipped`; taj historijski PR rezultat sam po sebi nije bio spec-64 acceptance. Implementacija W9.19 je ranije bila na SHA `40072d221b29d5c4e7129fb56aca9282f73d44e2`, PR CI run `52307189536`, docs checkpoint `52312103075` i Perf `52312103064` prošli su. Faza 0 i raniji PR dokazi su sačuvani ispod i u [historiji §2.11](../EXECUTION-PLAN-HISTORY.md). Sljedeći aktivni paket je W9.20 (`BA-obs-06`; [paket 515](515-w920-ba-obs-06-bounded-audit-snapshot.md)).

**Opseg:** samo `BA-obs-05` — posebna default-deny schema/field allowlista, registry-driven isključenje tajni i dokaz da se preširok poslovni sadržaj ne serijalizuje. W9.18 i W9.17 ostaju nepromijenjeni; `BA-obs-06`–`BA-obs-18` ostaju zasebni nalazi. Nema Prisma sheme ni migracije.

## Nalaz i acceptance kriteriji

Prije W9.19 je config snapshot birao određena polja po tabelama, ali je i dalje izvozio operativne poslovne redove: nazive/opise/ID-eve pravila, kalendare i praznike, katalog usluga, OU/grupe, form schema, globalne response-template bodies i playbook korake. Settings allowlist iz W9.18 ograničavala je sedam observability policy ključeva, ali nije provjeravala registry `visibility` na serialization boundaryju. Tako je buduća promjena klasifikacije/serijalizacije mogla vratiti tajnu ili poslovni sadržaj u bundle.

W9.19 zahtijeva:

1. snapshot vlastitu stabilnu shemu i tačnu root/nested field allowlistu — ne široki config-versioning DTO niti prolaz ORM reda;
2. eksplicitnu settings allowlistu uz registry-driven odbijanje `secret`, nepoznatih ključeva, string sadržaja i runtime type mismatcha na read i JSON boundaryju;
3. negativni invariant za sve secret setting definicije, neallowlistane postavke i poslovne redove/tekst/form schema/template/playbook sadržaj;
4. manifest koji otkriva dozvoljene setting ključeve i namjerno izostavljene kategorije;
5. unit/integration/E2E regresije, bez E2E nad produkcijom i bez resetovanja baze.

## Implementacija

- `stream-support-bundle-config-snapshot.ts` emituje dedicated `schemaVersion: 2` format sa samo `schemaVersion`, `capturedAt`, `settings` i `inventory` na rootu.
- `support-bundle-content-allowlist.ts` definiše root field allowlistu, inventory field allowlistu i sedam policy setting ključeva. Projekcija inventara prihvata samo 12 ne-negativnih sigurnih cjelobrojnih brojača; dodatni ključevi ili raw objekti se ne serializuju, a neispravna brojka prekida export.
- Settings su ponovo filtrirani neposredno prije serijalizacije prema `SettingsRegistry`: definicija mora postojati, ne smije biti `visibility: 'secret'`, mora biti `boolean`/`number` i runtime vrijednost mora odgovarati registry tipu; `NaN`/beskonačni brojevi se odbacuju. `SupportBundleService` dobija registry kroz `SETTINGS_REGISTRY` DI token i već na read granici preskače secret/string definicije, pa se za secret nikad ne poziva `getSetting`.
- Strukturne sekcije zamijenjene su isključivo count upitima za routing rules, business-hours calendars, SLA profile/rules/escalations, priority matrix, services, form versions, OU, groups, global response templates i playbooks. Serializer ne poziva `findMany`, ne prenosi ID/name/URL/opis/slobodan tekst, a ne čita form schema, template bodies ni playbook steps. Response-template count je ograničen na globalne (`ownerUserId: null`) šablone, kao prethodni snapshot.
- Manifest sadrži `redactions.configSnapshot`: konkretni uključeni setting ključevi i kategorije izostavljenih registry secreta, neallowlistanih postavki, identifikatora, environment-bound podataka, form schema, template body i playbook sadržaja. Ako snapshot nije uključen, disclosure je `null`.
- Postojeći `RepeatableRead` transaction, stream/archive admission, limiti i route/export scope nisu mijenjani.

## Testni dokaz

Novi/prošireni `support-bundle-content-allowlist.spec.ts` dokazuje: sedam dozvoljenih postavki; secret, nedostajući/nepoznat registry metadata i nepodržani tip se odbacuju; runtime type mismatch i ne-finite brojevi se ne serijalizuju; secret ključevi/vrijednosti i neallowlistani poslovni podaci ne prolaze JSON granicu; tačan root/inventory schema; count-only query putanja bez `findMany`; projekciju nepoznatih poslovnih polja; odbijanje negativnih, decimalnih, ne-finite, unsafe i string countova; manifest disclosure.

Synthetic unit acceptance je promijenjen sa „izvoz svih 6.000 service redova/hash-a“ na „broji 6.000 redova, ali ne čita niti izvozi redove“. `support-bundle-large-synthetic.integration.spec.ts` sada koristi disposable PostgreSQL i provjerava stvarni count uz odsustvo fixture ID-a, naziva i slug-a u JSON snapshotu.

Spec 64 je proširen da preuzme `configuration + recent-logs`, provjeri config snapshot v2/root/settings/inventory allowliste i manifest disclosure, uz postojeći redaction assertion za recent logs. Spec nije pokrenut lokalno: ovaj rad nije dobio pozitivnu disposable-target attestation. Lokalni Jest collect integration testa je sa `PRIVACY_IT_DATABASE_URL` eksplicitno unset dao **1 skipped** — to samo po sebi nije integration pass. PR CI disposable-database rezultat je naveden u gateovima ispod. Nema migracije ni E2E izvršavanja na produkciji.

## Lokalni gateovi i preostali acceptance

- Targeted backend Jest (12 observability suiteova): **63 passed / 0 failed**. Prvi focused run (5 suiteova) bio je **28/28**.
- `npm run build` (`nest build`): **passed**.
- `npm run lint` (`eslint . --max-warnings=0`): **passed**.
- PostgreSQL integration: **passed in PR CI** — implementation-head PostgreSQL + Redis job [`161768581889`](https://github.com/mudzy992/help-desk-enterprise/actions/runs/52307189536/job/161768581889) i follow-up job [`161785210033`](https://github.com/mudzy992/help-desk-enterprise/actions/runs/52312103075/job/161785210033) prošli su, oba uključujući `Run real PostgreSQL integration suites`. W9.19 synthetic integration shard je registrovan u isolated runneru. Pokušaj dohvaćanja prvog joba radi potvrde konkretnog testa završio je EOF, pa se ne tvrdi pojedinačni spec rezultat. Lokalni safe collect ostaje **1 skipped** jer `PRIVACY_IT_DATABASE_URL` nije postavljen. Harness test **38/38** je samo registration/isolation contract, ne zamjena za CI DB pass.
- E2E u tadašnjem PR checkpointu (historijsko stanje prije kasnijeg acceptancea): spec 64 izmijenjen; acceptance je tada bio pending. Implementation-head PR run `52307189536` označio je E2E critical/install jobs kao `skipped`; dokumentacijski checkpoint [`52312103075`](https://github.com/mudzy992/help-desk-enterprise/actions/runs/52312103075) izvršio je E2E critical-flows smoke **28/28** uz preflight i disposable-target attestation. PR deploy-wait bio je `skipped`, pa taj PR checkpoint nije bio W9.19 spec-64 acceptance. Kasniji accepted dispatch [`52511176069`](https://github.com/mudzy992/help-desk-enterprise/actions/runs/52511176069) prošao je spec 64 kao dio **12/12** odabranih testova. Ne resetovati bazu; ne koristiti produkciju.
- `wiring:check`: **passed**, 99 controllera / 645 ruta.
- `audit:traceability`: **700/700**, 500 zatvoreno / 200 otvoreno; `audit:traceability:test` **24/24 passed**.
- Docs guard: **32 stranice / 8 prijevoda / 10 provjera**; docs tests **9/9 passed**; `git diff --check` passed.
- E2E statička provjera: `npx tsc --noEmit` passed; selector/completeness testovi **29/29 passed**. Stvarni changed-path selector mapira ovu granu na `47,64` bez fallbacka (W9.19 putanje na 64); full Playwright `--list` nalazi **136 testova / 61 fajl**, uključujući spec 64, bez install-wizard 51–53. Samo lista/selector provjere — browser/setup nije pokrenut, bazi nije pristupljeno niti resetovana.
- Tadašnji CI PR checkpointi: **passed** — implementation-head run [`52307189536`](https://github.com/mudzy992/help-desk-enterprise/actions/runs/52307189536); documentation checkpoint [`52312103075`](https://github.com/mudzy992/help-desk-enterprise/actions/runs/52312103075) uključujući backend build/test, PostgreSQL + Redis integration, Docs guard, E2E critical-flows smoke i CI gate. Perf [`52307189613`](https://github.com/mudzy992/help-desk-enterprise/actions/runs/52307189613) i follow-up [`52312103064`](https://github.com/mudzy992/help-desk-enterprise/actions/runs/52312103064) su passed. E2E 28/28 je tada prošao uz disposable-target attestation, ali PR deploy-wait je bio `skipped` i spec 64 deferred; kasniji spec-64 acceptance je dokumentovan u statusu iznad i u accepted dispatchu [`52511176069`](https://github.com/mudzy992/help-desk-enterprise/actions/runs/52511176069).
- Nema migracije niti produkcijske promjene.

## Registar i handoff

`BA-obs-05` je **zatvoren** nakon korisničkog prihvatanja zelenog dnevnog CI-ja: dispatch [`52511176069`](https://github.com/mudzy992/help-desk-enterprise/actions/runs/52511176069) prošao je specove 56, 57, 58, 59, 60, 63 i 64 (**12/12**), uključujući spec 64. Nije pokrenut novi E2E rerun. Val 9 je sada **20/71 zatvoreno, 51 otvoren** (8 P1 / 29 P2 / 14 P3). Sljedeći aktivni paket je W9.20 (`BA-obs-06`, P2), čiji je handoff u [paketu 515](515-w920-ba-obs-06-bounded-audit-snapshot.md).
