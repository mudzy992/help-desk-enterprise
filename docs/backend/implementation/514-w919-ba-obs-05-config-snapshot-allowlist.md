# W9.19 — `BA-obs-05` (P2): default-deny diagnostic config snapshot

**Datum:** 2026-10-29

**Stanje:** implementacija je na aktivnoj grani; **nalaz ostaje otvoren do PR CI, disposable PostgreSQL integration i attested E2E acceptancea**. Faza 0 je završena prije prvog koda; klasifikacija je u [historiji §2.11](../EXECUTION-PLAN-HISTORY.md). Lokalni backend observability Jest skup **12 suite / 63 test passed**, `nest build` i puni backend ESLint (`--max-warnings=0`) prošli su.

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

Spec 64 je proširen da preuzme `configuration + recent-logs`, provjeri config snapshot v2/root/settings/inventory allowliste i manifest disclosure, uz postojeći redaction assertion za recent logs. Spec nije pokrenut lokalno: ovaj rad nije dobio pozitivnu disposable-target attestation. Integration test je samo učitan/kompajliran u Jestu sa `PRIVACY_IT_DATABASE_URL` eksplicitno unset; rezultat je **1 skipped**, ne integration pass. Nije izvršeno spajanje baze niti E2E na produkciji.

## Lokalni gateovi i preostali acceptance

- Targeted backend Jest (12 observability suiteova): **61 passed / 0 failed**. Prvi focused run (5 suiteova) bio je **28/28**.
- `npm run build` (`nest build`): **passed**.
- `npm run lint` (`eslint . --max-warnings=0`): **passed**.
- PostgreSQL integration: **pending** — mora proći u CI-u na pozitivno potvrđenom disposable targetu; lokalno nije izvršen. Sam integration-runner/harness contract test: **38/38 passed**; to nije real-DB acceptance.
- E2E: spec 64 izmijenjen, **run pending**. Koristiti CI selector koji preskače install-wizard specove; prije speca zahtijevati pozitivnu disposable-target attestation. Ne resetovati bazu; ne koristiti produkciju.
- `wiring:check`: **passed**, 99 controllera / 645 ruta.
- `audit:traceability`: **700/700**, 500 zatvoreno / 200 otvoreno; `audit:traceability:test` **24/24 passed**.
- Docs guard: **32 stranice / 8 prijevoda / 10 provjera**; docs tests **9/9 passed**; `git diff --check` passed.
- E2E statička provjera: `npx tsc --noEmit` passed; selector/completeness testovi **29/29 passed**. Stvarni changed-path selector mapira ovu granu na `47,64` bez fallbacka (W9.19 putanje na 64); full Playwright `--list` nalazi **136 testova / 61 fajl**, uključujući spec 64, bez install-wizard 51–53. Samo lista/selector provjere — browser/setup nije pokrenut, bazi nije pristupljeno niti resetovana.
- CI PR: **pending**; lokalni gateovi ne zamjenjuju CI/DB/E2E acceptance.
- Nema migracije niti produkcijske promjene.

## Registar i handoff

`BA-obs-05` ostaje **otvoren** dok PR CI, disposable PostgreSQL integration i attested E2E 64 ne prođu i paket ne dođe do predviđenog merge/acceptance closeouta. Val 9 zato zasad ostaje **19/71 zatvoreno, 52 otvorena**. W9.20 (`BA-obs-06`, P2) se ne započinje prije W9.19.
