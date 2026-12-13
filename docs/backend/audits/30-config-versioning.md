# Backend audit 30 — `config-versioning`

**Status:** audit završen  
**Datum:** 2026-10-23  
**Rizik modula:** kritičan  
**Baseline ocjena:** **3,59/10**  
**Nalazi:** 7 P1, 10 P2, 3 P3

## 1. Executive summary

`config-versioning` snima i primjenjuje settings, routing, SLA, catalog/forms i shared template/playbook konfiguraciju; podržava validate, diff, shadow, activate, rollback te signed/unsigned portable package import/export. Pozitivna osnova postoji: snapshot parser i validatori, secret exclusion, package checksum/HMAC, natural-key resolution, transakcijska aktivacija sa change-logom/auditom, razlog promjene i routing replacement u istoj transakciji.

Baseline je **3,55/10**. Sedam P1 nalaza pogađaju authorization, konkurentnost i istinitost rollbacka. Svaki ADMIN može bez read permissiona dobiti puni snapshot svih privatnih non-secret postavki; `settings.write`/import permission se tretiraju globalno bez assignment scopea. Validation se može isključiti, nakon čega DRAFT postaje VALIDATED i invalidan snapshot može biti aktiviran. Paralelne aktivacije nemaju candidate/previous-active CAS niti DB invariant „tačno jedan ACTIVE“, pa mogu ostaviti više ACTIVE redova i primijeniti stale snapshot. Apply semantika je hibridna: routing/SLA rules se globalno brišu, settings i dio SLA se samo upsertuju, a catalog/forms/templates tiho preskaču missing redove; verzija se ipak označi ACTIVE i rollback nije vjerna restauracija. Konfigurisani `scopes` upravljaju prvenstveno validacijom, ali collect/apply i dalje obrađuju sve domene. Package export može sa običnim `settings.write` iznijeti privatne i environment-bound vrijednosti.

Dodatni rizici su race u numeraciji verzija, orphan rollback DRAFT, stale validate/status transition, shadow koji ne zapisuje SHADOW status, neograničena lista/snapshot response veličina, nedostatak retentiona i većinski compile-blokirani testovi. Nema P0. Popravke nisu implementirane.

## 2. Scope i inventar

- 51 produkcijski TypeScript fajl;
- 4 direktna speca;
- 4.412 aktuelnih produkcijskih LOC;
- 1 controller i 4 injectable servisa/komponente;
- Prisma: `ConfigVersion`; primjenjuje `AppSetting`, routing, SLA, catalog/forms, response templates i playbooks;
- integracije: settings registry/cache, authorization, change-log/audit, routing, SLA, service catalog, templates i package signing;
- primarni E2E dokaz: 09.

Registarskih 4.463 LOC korigovano je na 4.412, a injectable inventar sa 2 na 4.

## 3. Authorization i snapshot disclosure

Controller traži ADMIN role. Create/activate/rollback/shadow/validate/export uglavnom traže `settings.write`, import traži `config.version.import`. Međutim list/get/diff nemaju read permission. `GET :id` vraća puni snapshot: privatne postavke, routing veze, OU/group reference, SLA, form schema, template body i playbook metadata. Secret settings se ispravno ne snimaju, ali „private“ nije isto što i bezopasno.

Bilo koji scoped ADMIN assignment može zato čitati globalnu konfiguraciju. Isto tako `settings.write` ili import permission iz bilo kojeg assignmenta prolazi RoleGuard bez konkretnog OU/service resourcea i daje globalnu aktivaciju/rollback/import moć. Za kritični globalni control plane potreban je eksplicitni global permission ili SUPER_ADMIN, MFA/re-auth i separation-of-duties; scoped assignment ne smije implicitno postati globalan.

Export koristi `settings.write`, ne zaseban export permission, i query `includeEnvironmentBound=true` odmah uključuje environment-bound privatne vrijednosti. Nema step-up potvrde ni policy zabrane za osjetljive non-secret URL-ove, DN-ove i identifikatore. Export mora imati zaseban permission, reason, re-auth i classification-aware allowlist.

## 4. Snapshot granica i secret handling

`collectConfigSnapshot` koristi public+private settings API, koji ne vraća secret vrijednosti. Apply dodatno preskače registry definicije označene secret. Portable export također izbacuje secret i po defaultu environment-bound settings. Ovo je dobra defense-in-depth osnova.

Snapshot ipak uvijek prikuplja routing, kompletan SLA, services/forms, OU/group reference i templates, bez obzira na `configuration.scopes`. `scopes` se upisuje kao metadata i koristi za izbor validatora, ali `applyConfigSnapshot` bez scope uslova poziva svih pet apply funkcija. Operator koji vjeruje da je verzionisanje ograničeno na settings može ipak aktivirati globalni routing/SLA/catalog/template state. To je kritično odstupanje ugovora.

Detail/diff/change-log mogu sadržati veliki privatni snapshot. `recordConfigVersionChange` zapisuje cijeli snapshot kao `after`, stvarajući dodatnu trajnu repliku. Nema klasifikacijske matrice ni field-level redakcije za privatne non-secret vrijednosti.

## 5. Validation i activation gate

Parser provjerava schema version i strukturu, a validatori pokrivaju settings, routing, SLA i forms. Aktivacija zahtijeva status VALIDATED ili SHADOW i razlog promjene. Međutim kada je `validationEnabled=false`, `validateConfigSnapshot` vraća praznu listu; `validate()` zatim DRAFT označi VALIDATED. `assertConfigActivationAllowed` također vidi nula grešaka. Postavka tako potpuno uklanja safety gate nad kritičnim destructive applyem.

Čak i uz validation uključen, catalog lifecycle/classification/availability, template/playbook semantika i puna primjenjivost missing recorda nisu adekvatno validirani. `blockActivationOnError=false` utiče na revalidation pri activationu, a status može ostati VALIDATED nakon promjene registryja/referenci. Snapshot je immutable u aplikaciji, ali live reference nisu.

Validation bypass za kritični control plane ne smije postojati; može postojati samo break-glass workflow sa SUPER_ADMIN+MFA, drugim odobravateljem, reasonom i eksplicitnim audit alarmom.

## 6. Apply i rollback istinitost

Apply je jedna DB transakcija, ali domene imaju različitu semantiku:

- routing briše sva pravila i kreira snapshot set;
- SLA rules/escalations brišu sve odsutne redove;
- calendars/profiles/priority matrix samo upsertuju i ne uklanjaju odsutne;
- settings samo upsertuje snapshot ključeve i ne vraća odsutne/resetovane vrijednosti;
- catalog/forms ažuriraju samo postojeće ID-eve, missing red tiho preskaču;
- templates/playbooks koriste `updateMany`, a `count=0` se ignoriše;
- personal templates su namjerno izvan scopea.

Verzija se nakon toga bez completeness dokaza označava ACTIVE. „Rollback“ zato može globalno obrisati novija routing/SLA pravila, ali ostaviti novije calendars/settings/matrix vrijednosti i preskočiti obrisan catalog/template zapis. Rezultat nije snapshot ni vjerna restauracija, nego nedokumentovan merge/replace hibrid.

Svaka domena mora imati eksplicitni REPLACE/MERGE/REFERENCE_ONLY ugovor, preflight plan sa create/update/delete/skip brojevima i hard failure za neočekivani missing row. ACTIVE status smije nastati samo kada post-apply recollect/hash odgovara očekivanom snapshotu.

## 7. Concurrency i stanje verzija

`nextVersionNumber()` radi read-max + 1 pa create. Paralelni create/import/rollback može dobiti isti broj i jedan završava raw unique konfliktom. Važnije, activate čita candidate i previousActive izvan transakcije. `persistActivatedConfigVersion` zatim updateuje oba po ID-u bez status predicatea/versiona. Dvije paralelne aktivacije mogu obje primijeniti snapshot, demotirati isti previous active i obje postati ACTIVE. Schema nema partial unique invariant za jedan ACTIVE.

Validate radi read pa `update(id,status=VALIDATED)` bez `where status=DRAFT`; race s aktivacijom/rollbackom može vratiti status unazad. Rollback target/current se čitaju prije transakcije. Rollback prvo kreira novi DRAFT van activation transakcije; apply failure ostavlja orphan rollback verziju. Shadow ne zapisuje status SHADOW, iako activation helper prihvata taj status; workflow status je nepotpun.

Potrebni su DB advisory/global config lock, partial unique ACTIVE invariant ili singleton active pointer, status/version CAS, sekvenca/DB-generated version i rollback create+activate u jednoj transakciji.

**Status (W3.27, 2026-12-06): `-04` zatvoren.** [`424`](../implementation/424-w327-ba-config-versioning-04-single-active-activation.md).
Aktivacija sada uzima `pg_advisory_xact_lock(hashtext('config-versioning:activate'))` kao prvu naredbu transakcije, pa se kandidat, njegov status i trenutni ACTIVE čitaju **pod bravom** (prije: sve izvan transakcije). Promocija je CAS (`updateMany where {id, status}` nad statusom pročitanim pod bravom) — `count !== 1` daje `409 CONFIG_STALE` i ništa se ne upisuje. Baza dobija partial unique index `ConfigVersion_single_active` (migracija `20271206100000_w327_single_active_config_version`, koja i popravlja zatečene duplikate: najnoviji ACTIVE ostaje, ostali prelaze u `VALIDATED`), a `P2002`/`23505` na tom indeksu se prevodi u isti `CONFIG_STALE` umjesto 500. Redoslijed bravi je fiksan (advisory → revision), pa deadlocka nema po konstrukciji. Dokaz: 10 unit testova + PostgreSQL integracija sa dvije konekcije (baza odbija drugi ACTIVE; druga aktivacija se izvršava poslije commita prve i vidi je; dva pisca nad istim kandidatom — tačno jedan promoviše). **`-08` (`nextVersionNumber` read-max race), `-09` (validate/status CAS) i `-10` (rollback DRAFT van transakcije) ostaju otvoreni** i dijele isti mehanizam, pa su prirodno sljedeći paket. Treći defekt je nađen **poslije merge-a**, na živom stacku: promocija je pisala change-log red kao `update` sa praznim `before`, što recorder odbija (`DIFF_CONTRADICTS_ACTION`), pa je aktivacija vraćala 500 iako su i unit i integracioni testovi bili zeleni — vidi §9 dokumenta [`424`](../implementation/424-w327-ba-config-versioning-04-single-active-activation.md). Popravljeno istog dana (`before` = snapshot kandidata, `after` = materijalizovani snapshot) i pokriveno testom koji prolazi kroz stvarni recorder. Drugi sloj istog kvara: audit metadata je nosila `previouslyActiveVersion`, a allowlista akcije ga nije dozvoljavala (`AUDIT_METADATA_FIELD_NOT_ALLOWED`), pa je transakcija padala i poslije te popravke — rješeno podizanjem schema verzije na 2 za `config_version.activate`/`rollback` i testom koji pinuje stvarnu metadata (§10 dokumenta `424`). Treći sloj: rollback je svoj red pravio kao `DRAFT`, a aktivacija pod bravom traži `VALIDATED`/`SHADOW`, pa je svaki rollback vraćao `CONFIG_VALIDATION_FAILED`; red se sada stvara kao `VALIDATED` (§11), dok premještanje `create`-a u transakciju ostaje nalaz `-10`.

**Status (W3.28, 2026-12-06): `-05` zatvoren.** [`425`](../implementation/425-w328-ba-config-versioning-05-per-domain-apply-parity.md).
Apply više nije nedokumentovan hibrid: `config-apply-contract.ts` je tabela koja za svaki domen (settings/routing/sla/catalog/templates) kaže `mode` (`upsert` / `replace` / `upsert-with-child-replace`), koje tabele faza piše, šta može obrisati, **zašto** neki red preskače i kako se parity dokazuje (`exact` / `hash` / `set`); ista tabela se servira kroz `GET /config-versions/apply-contract` i pinuje se specom. `GET /config-versions/:id/apply-plan` je preflight: po domenu koliko se dodaje/mijenja/**briše**, koji redovi se preskaču, da li bi validacija blokirala aktivaciju, i koje sekcije se nikad ne primjenjuju (`references`), bez ijednog upisa. `ACTIVE` je sada dokaz parityja: `verifyAppliedConfigSnapshot` se izvršava **unutar** aktivacione transakcije, prije demote-a i promocije, čita kroz isti klijent i poredi settings (polje po polje), routing (cijeli set, jer je replace), SLA (kalendari sa praznicima, profili, pravila, eskalacije, matrica + „ništa drugo nije preostalo"), catalog (`catalogStateHash`) i templates (identitet + `isActive`); neslaganje daje `409 CONFIG_APPLY_PARITY_MISMATCH` sa `details[].path` i rollback-uje sve. Dokaz: 11 novih unit testova + frontend mapiranje `errorParity`. 

**Status (W3.29, 2026-12-06): `-06` zatvoren.** [`426`](../implementation/426-w329-ba-config-versioning-06-scope-gated-collect-apply.md).
Scope sada upravlja svim fazama kroz jednu funkciju: `config-versioning-scopes.ts` mapira scope→apply domene (`service_catalog` i `service_forms` dijele `catalog`) i računa **efektivni scope kao presjek** snapshot-ovog i konfigurisanog — snapshot sa `settings` nema routing sekciju, pa bi primjena pod širim scope-om obrisala sva pravila (routing je replace domen), a paket iz drugog okruženja ne smije primijeniti domene koje ova instalacija ne upravlja. Collect projektuje snapshot na svoj scope (bez `catalog` scope-a nema ni `catalogStateHash`), validate koristi efektivni scope, `diff` projektuje oba snapshot-a prije poredjenja, `applyConfigSnapshot(..., { domains })` **ne dira** domen van scope-a (ni upis, ni replace, ni brisanje), a parity provjerava tačno primijenjene domene. Prazan presjek se odbija sa `NO_DOMAIN_IN_SCOPE` (`CONFIG_VALIDATION_FAILED`) — verzija koja ne opisuje nikakvu izmjenu ne postaje ACTIVE. Dokaz: 15 novih unit testova. Sljedeći po planu: **`-11`** (W3.33: tiho preskakanje missing reda u catalog/forms/templates).

**Status (W3.32, 2026-12-06): `-08`, `-09` i `-10` zatvoreni.** [`429`](../implementation/429-w332-ba-config-versioning-08-10-identity-and-status-inside-transaction.md).
Sva tri su bila ista greška u tri oblika — **odluka se donosi izvan transakcije koja je izvršava**. `-08`: broj verzije se sada bira pod `pg_advisory_xact_lock(hashtext('config-versioning:version-number'))` i insertuje u istoj transakciji (`create-config-version-row.ts` je jedino mjesto gdje verzija nastaje, za create/import/rollback), a `createConfigVersion` retry-uje `P2002` do tri puta pa kaže `CONFIG_STALE` sa `context.reason='version-number-conflict'`. `-09`: `updateStatus` je zamijenjen `transitionStatus(id, ['DRAFT'], 'VALIDATED')` compare-and-setom; kad CAS izgubi, `validate` ponovo čita red — idempotentno ako je drugi pisac uradio isto, `409 CONFIG_STALE` ako je red otišao dalje. `-10`: `persistActivatedConfigVersion` prima tačno jedno od `candidateId`/`createCandidate(tx)`, pa rollback red nastaje **unutar** aktivacione transakcije, poslije activation locka; neuspjeli apply ne ostavlja orphan verziju. Redoslijed bravi je fiksan (activation → version-number → settings), što deadlock čini nemogućim po konstrukciji. Bez migracije: `version` je već `@unique`, jedinstveni indeks za jedan ACTIVE već postoji. Dokaz: 11 unit testova + **PostgreSQL integracija sa dvije konekcije** (dva istovremena kreatora dobiju dva različita, uzastopna broja).

**Status (W3.31, 2026-12-06): `-07` zatvoren.** [`428`](../implementation/428-w331-ba-config-versioning-07-export-requires-identity-proof.md).
Izvoz paketa više nije običan `settings.write` GET: traži **svjež dokaz identiteta** za vlastitu zatvorenu namjenu `config-export` (TOTP kod ili jednokratni passkey marker vezan za sesiju) kroz isti `StepUpPolicyService` koji koriste ostale privilegovane operacije, a `includeEnvironmentBound=true` dodatno traži **lokalnog SUPER_ADMIN-a** (`requireLocalSuperAdmin`), pa scoped administrator ne može otvoriti varijantu s environment-bound vrijednostima. Metoda dokaza se upisuje u reviziju (`config_version.export` schema **v2**, polje `stepUp`), kod putuje headerom `X-Step-Up-Code` (nikad query string, koji ide u access log), a CLI konzola — koja ionako ima `DATABASE_URL` — bilježi `stepUp: 'cli'` umjesto lažnog TOTP-a. UI: dugme za izvoz otvara postojeći `IdentityConfirmDialog` s namjerom `config-export`. Dokaz: 5 backend testova + 3 frontend testa + ugovor namjena i audit schema pinovi. Sljedeći po planu: **`-08`** (W3.32).

**Status (W3.30, 2026-12-06): `-03` zatvoren.** [`427`](../implementation/427-w330-ba-config-versioning-03-validation-always-gates-activation.md).
Validacija se sada **uvijek** računa — `validationEnabled=false` ne može isključiti kapiju (prije je `validate` vraćao `valid:true` za snapshot koji niko nije pogledao, promovisao `DRAFT → VALIDATED` i pustio destruktivni apply). Kapija ima jedna vrata: break-glass, koji traži **sva tri** uslova — `blockActivationOnError=false`, SUPER_ADMIN akter i eksplicitno `acknowledgeValidationErrors:true`; bez toga `409 CONFIG_VALIDATION_FAILED` sa `context.reason` (`validation-blocked` / `break-glass-required` / `mandatory-rule-violated`). Strukturalne invarijante kataloga se ne mogu waive-ovati nikad (primjena kvari stanje), dok je routing coverage od sada policy provjera koja je waivable — prije je bio „mandatory", što bi break-glass učinilo mrtvim kodom. Waive se upisuje u audit metadata `validationBypass` (schema v3: broj + kodovi, nikad poruke), a `apply-plan.activationReady` više nikad nije `true` uz postojeće probleme (`activationRequiresBreakGlass` kaže da put postoji). Break-glass namjerno nema UI dugme — to je rijedak ručni čin SUPER_ADMIN-a kroz API. Dokaz: 10 novih/izmijenjenih testova + 98 suita/508 testova.

**Status (W3.33, 2026-12-06): `-11` zatvoren.** [`430`](../implementation/430-w333-ba-config-versioning-11-snapshot-rows-applied-or-refused.md).
Tišina je bila tročlana: faza je preskakala red bez živog cilja (`if (current === undefined) continue`), zatim ga **vraćala kao primijenjenog** (`applied.get(id) ?? row`), a parity poredi `applied` sa **živim** stanjem — obje strane bez reda, pa se slažu. Popravka nije `else` u templates nego jedno pitanje na kraju apply-a za sve domene: `findUnappliedSnapshotRows(desired, applied, domains)` provjerava **prisustvo** (vrijednosti ostaju parity, W3.28) i baca `409 CONFIG_APPLY_INCOMPLETE` sa `details[].path` prije parityja, unutar aktivacione transakcije, pa nema demote-a, nema promocije, nema change-log ni audit reda. Identitet reda je `id`, a za matricu prioriteta `IMPACT:URGENCY` (prirodni ključ upserta); provjera poštuje scope (W3.29), a header-only `templates` sekcija nije nedostatak. Templates faza sada odbija snapshot red bez zajedničkog živog cilja **prije** ijednog upisa (lični šabloni se i dalje nikad ne diraju — samo više ne mogu biti u snapshotu koji se aktivira) i gradi `applied` samo od stvarno upisanih redova. Dokaz: 6 unit testova za checker + 5 dodataka u postojećim suitama + **PostgreSQL integracija** (nepostojeći šablon → greška, nula upisa, nula change-log redova). Bez migracije. Sljedeći po planu: **`-12`** (`W3.64` u P2 seriji; ako se povuče naprijed, `W3.34`).

## 8. Package import/export integritet

Package ima hard file-size limit, strict top-level parser, canonical SHA-256 checksum, opcionu HMAC signature i timing-safe provjeru. Import nikada direktno ne aktivira; unresolved reference blokira snapshot. Natural-key mappings i provenance se čuvaju. Secret settings su isključene.

Ipak unsigned package se dopušta jednim `confirmUnsigned` flagom istog operatora. Nema trusted-key ID/rotation, source allowlist, anti-replay ni environment policy. HMAC shared key dokazuje samo posjedovanje zajedničke tajne, ne autora. `exportedAt` se strukturno tretira kao proizvoljan neprazan string, a `sourceVersion` nema positive bound.

Parser ograničava ukupne bajtove, ali nema per-array count/depth/string limite za sve nested JSON vrijednosti (`schema`, weeklyHours, settings). 10 MB adversarial package može proizvesti visok CPU/DB plan i ogromnu validation listu. Import numeracija ima isti race, a audit metadata čuva kompletne mappings/created/skipped provenance podatke bez retention odluke.

**Status (W3.65, 2026-12-10): `-13` zatvoren.** [`432`](../implementation/432-w365-ba-config-versioning-13-package-identity.md).
Paket je bio datoteka, ne poruka: HMAC jednog zajedničkog ključa dokazivao je posjedovanje tajne, ne autora, a rotacija je obesmislila svaki paket u letu. Sada paket **imenuje** svoj identitet i ključ (`packageId`, `signatureKeyId`, format 2 — oba unutar kontrolnog zbira, pa downgrade na v1 pada na checksumu), a server provjerava potpis protiv **prstena pouzdanih ključeva** (`CONFIG_PACKAGE_SIGNING_KEYS` + `…_ACTIVE_KEY_ID`; stari `CONFIG_PACKAGE_SIGNING_KEY` ostaje u prstenu kao `legacy`, pa se rotira bez prekida). Peto stanje potpisa — `unknown_key` — je odvojeno od `invalid`, jer se „dodaj ključ" i „datoteka je mijenjana" rješavaju različito. Anti-replay je ledger `ConfigPackageImport` (migracija `20271210100000_w365_package_import_ledger`, aditivna) ključan identitetom paketa (`packageId`, ili `checksum:<sha256>` za format 1): red se upisuje **prije** alokacije broja verzije u istoj transakciji, pa `P2002` ⇒ **409 `CONFIG_PACKAGE_REPLAYED`** i nijedan broj nije potrošen; dva paralelna uvoza daju tačno jednu verziju. Izvor i starost su postali settings (`packageImport.allowedSourceEnvironments`, `packageImport.maxAgeDays`, default bez ograničenja) sa **409** `CONFIG_PACKAGE_SOURCE_NOT_ALLOWED`/`CONFIG_PACKAGE_EXPIRED`; paket bez imena izvora ne prolazi allowlistu. Verdict je **jedan** (`evaluateConfigPackageImportGate`), pa preview i uvoz ne mogu se razilaziti: `canImport` je sada `blockers.length === 0`. Nepotpisan uvoz ostaje moguć samo na instalaciji **bez** prstena, uz `confirmUnsigned` **i** syjež dokaz identiteta (nova namjena `config-import`, kod u zaglavlju) upisan u audit; uz prsten se nepotpisan paket odbija (`CONFIG_PACKAGE_SIGNATURE_REQUIRED`). Zaglavlje ima oblik: `exportedAt` je ISO instanta koja prolazi round-trip (nepostojeći datum pada), `sourceVersion` ≥ 1, a `assertConfigPackageStructure` odbija dokument dublji od 24, sa više od 200 000 čvorova, nizom dužim od 20 000 ili stringom dužim od 65 536 — prije nego što parser uopšte počne. Dokaz: 51 backend test (uključujući **PostgreSQL integraciju** sa dva paralelna uvoza) i 7 frontend testova. Sljedeći po planu: **`-14`** (`W3.66`).

## 9. Shadow, diff i operativna sigurnost

Shadow uzima zadnjih 200 tiketa i poredi routing/SLA rezultat. To je bounded i korisno, ali nije reprezentativan sample po OU/service/priority, nema seed/coverage metriku i ne obuhvata settings/catalog/forms/templates efekte. Ne zapisuje rezultat, actor, timestamp ni SHADOW status; ne postoji acceptance threshold koji blokira activation.

Diff radi potpuno in-memory nad dva snapshot JSON-a. List vraća sve verzije bez paginationa; get vraća cijeli snapshot. Nema retention/arhiviranja, snapshot compression, size budgeta, checksum/hash kolone ni corruption detection za lokalne ConfigVersion redove. Jedan malformiran historijski snapshot može srušiti list jer svaki zapis prolazi parser.

Cache invalidation se omotava oko transakcije, ali apply-settings poziva shared invalidation tokom transakcije za svaki ključ. Potrebno je dokazati da nijedan drugi proces ne repopulira stale vrijednost prije commit/post-commit invalidacije; invalidation treba biti post-commit, cross-instance i domenski potpuna.

**Status (W3.64, 2026-12-07): `-12` zatvoren.** [`431`](../implementation/431-w364-ba-config-versioning-12-shadow-evidence.md).
Shadow provjera je bila **proračun bez prošlosti**: pročita kandidata i aktivnu verziju, uporedi 200 tiketa, vrati dva brojača i zaboravi. Nije pisala aktera, vrijeme ni rezultat, a `SHADOW` je ostajao mrtva vrijednost enuma koju je aktivacioni helper već prihvatao. Sada je događaj: dokaz živi na redu verzije (`shadowedAt`, `shadowedByUserId`, `shadowResult` — migracija `20271207100000_w364_shadow_evidence`, aditivna), a upis statusa i dokaza je **jedna** naredba sa uslovom „ako je verzija još shadowable" (`VALIDATED → SHADOW`; `DRAFT` ostaje `DRAFT` jer shadow nije validacija; `count 0` → `CONFIG_STALE`), uz audit `config_version.shadow` u istoj transakciji (brojevi i omjeri, nikad sadržaj tiketa). „Prihvatljivo" je sada aritmetika sa verzijom politike: omjer se računa **po tiketima** (`ticketsWithMismatch / sampleSize`), prag je inkluzivan, prazan uzorak **nije** prihvatanje, a `policyVersion` + `maxMismatchRatio` idu u dokaz. Kapija se uključuje eksplicitno (`private.configVersioning.shadowMode.requireAcceptedRun`, default isključeno, jer `shadowMode.enabled` je default uključen) i blokira aktivaciju sa **409 `CONFIG_SHADOW_THRESHOLD_NOT_MET`** (`context.reason = 'no-run' | 'mismatch-ratio'` sa brojevima) unutar aktivacione transakcije, pod lockom; rollback kapiju ne traži jer je to izlaz u nuždi. Odgovor verzije sada nosi zabilježenu provjeru, pa je ekran vidi i poslije reload-a i poslije aktivacije. Dokaz: 40 backend testova (unit + **PostgreSQL integracija**) i 4 frontend testa. Sljedeći po planu: **`-13`** (`W3.65` u P2 seriji).

**Status (W3.67, 2026-12-12): `-15` zatvoren.** [`434`](../implementation/434-w367-ba-config-versioning-15-snapshot-integrity-and-pagination.md).
Lista je postala **stranica** (`?limit=&cursor=&status=` → `{ items, hasMore, nextCursor }`, default 25 / maksimum 100), sa cursorom na broju verzije — koloni koja se nikad ne mijenja i dodjeljuje se pod lockom, pa stranica ne može preskočiti ni ponoviti red. `list` više ne parsira snimke: sažetak po redu nosi `snapshotIntegrity`, pa oštećen istorijski red više ne ruši ekran. Snimak je dobio **otisak i budžet** (migracija `20271211100000_w367_snapshot_integrity`): `snapshotHash` (SHA-256 kanonske serializacije, sortiranje po kodnim jedinicama — ne po lokali) i `snapshotBytes`, zapisani u istoj naredbi kao snimak; snimak veći od 8 MiB se odbija prije nego red nastane. Provjera otiska je ugrađena u `get`, `diff`, `applyPlan`, `validate`, `activate`, `shadow`, `rollback` i **izvoz paketa**, sa tri javna stanja (`ok`/`untracked`/`corrupt`) i **409 `CONFIG_SNAPSHOT_CORRUPTED`** koja nosi oba hasha. Diff ima budžet veličine i broja promjena (`CONFIG_DIFF_TOO_LARGE`), a `npm run cli:config-version-snapshots verify|backfill` fingerprintuje redove starije od kolone i **nikad** ne prepisuje neslaganje. Dokaz: 20 backend testova (ukupno 92 suite / 536) i 3 frontend testa (ukupno 1 988). Sljedeći po planu: **`-16`** (`W3.68`).

**Ispravka (W3.67b, 2026-12-06): `-15` je imao rupu na write putu.** [`438`](../implementation/438-w367b-activation-keeps-its-fingerprint.md). Dnevni CI run `47628140588` je `09-config-ops` rušio na `409 CONFIG_SNAPSHOT_CORRUPTED` — na **ACTIVE** redu, sa `expectedBytes === actualBytes` i dva različita hasha. Uzrok nije bio upad nego naš upis: `persistActivatedConfigVersion` zamjenjuje snimak onim što je apply zaista upisao (`applied = snapshot + appliedCatalog + appliedTemplates`, a katalog nosi `entitySetHash` iste dužine), a `snapshotHash`/`snapshotBytes` su ostajali od kandidata. Pošto `shadow` provjerava **ACTIVE red kao baseline**, jedna takva aktivacija je trovala sve kasnije shadow/validate pozive do ručne intervencije; vidjelo se samo kad je apply materijalizovao razliku (paralelni spec promijeni katalog ili šablon), zato je sedmicama izgledalo kao flakiness. Popravka: fingerprint se računa iz istog snapshota koji se upisuje, u istoj naredbi, pa invariant „red odgovara onome što je upisano" vrijedi po konstrukciji. Dokaz: 2 nova unit testa (ukupno 20 u `persist-activated-config-version`, cijeli modul 47 suita / 308 testova) i **2 PostgreSQL integraciona testa** (round-trip u redu, i negativna kontrola koja bez popravke ostaje `corrupt`). Već otrovana instalacija se ne „popravlja" prepisivanjem hasha — snimi se nova verzija iz živog stanja i aktivira ([runbook §8](../../../ops/runbook/e2e-stack-outage.md#8-popravka-aktive-verzije-sa-pogresnim-fingerprintom)).

## 10. Audit, privacy i retention

Activate/rollback/import/export imaju audit, a activate/rollback i change-log. Create, validate, shadow, list/get/diff nemaju potpuni security audit. Za kritični control plane posebno nedostaju validation result, shadow result/sample, failed activation/import i package preview/download read audit politika.

ConfigVersion snapshot, importMeta, change-log i audit mogu trajno duplicirati privatnu konfiguraciju, form schema i template body. Nema retention, legal hold, encryption-at-rest/classification ni creator anonymization matrice. `createdByUserId` se SetNull, ali audit/change-log replike ostaju po svojim pravilima.

**Status (W3.68, 2026-12-20): `-16` zatvoren.** [`435`](../implementation/435-w368-ba-config-versioning-16-retention-matrix.md).
Matrica je sada eksplicitna i izvršna. Nova retention kategorija **`configContent`** (`private.privacy.retention.configContentDays`, default **0**, minimum **365**, obavezan probni prolaz, red izvršenja prije `audit`) redaktuje snimak verzije **poslije `COALESCE(activatedAt, createdAt)`**: skelet ostaje (broj, status, datumi, `schemaVersion`/`capturedAt`/`scopes`/`rollbackOfVersion`, preračunat `snapshotHash`/`snapshotBytes`), a odlazi sav sadržaj — vrijednosti postavki (uključujući SMTP/IMAP lozinke i captcha/webhook secrete), routing, SLA, katalog, šeme obrazaca, šabloni i reference. U istom prolazu: `ChangeLog` replika gubi `reason` i `diff` (puni before/after par), `importMeta` zadržava provinijenciju a gubi `stepUp`/`mappings`/`checksum`, a **anonimizacija** čisti `createdByUserId`, `shadowedByUserId` i `actorUserId` u dokazu sjenke (brojači ostaju). Aktivna verzija se nikad ne dira, pravna blokada vlasnika se poštuje, a upis je compare-and-set na novoj koloni `snapshotRedactedAt` (migracija `20271220100000_w368_config_retention`, aditivna). Redaktovan snimak ostaje parsabilan, pa lista i detalj rade — ali **svaka odluka** (`diff`, plan primjene, `shadow`, `rollback`, izvoz paketa) ga odbija sa **409 `CONFIG_SNAPSHOT_REDACTED`**, jer bi prazna konfiguracija inače značila „obriši sve". Odgovor verzije nosi `snapshotRedactedAt`, a lista bedž „sadržaj istekao". Dokaz: 16 backend testova i 4 frontend testa; lokalno 162 suite / 902 testa zeleno. Sljedeći po planu: **`-17`** (`W3.69`).

**Status (W3.69, 2026-12-21): `-17` zatvoren.** [`436`](../implementation/436-w369-ba-config-versioning-17-post-commit-invalidation.md).
Invalidation je sada **dug, ne pokušaj**. `activate`/`rollback` zakazuju `configuration.apply` u **istoj transakciji** koja piše konfiguraciju (`CacheInvalidationService.schedule`, dedupe `revision:sha256('applied')`, `maxAttempts 20`), pa rollback primjene ne ostavlja obavijest, a commit je čini trajnom i poslije restarta. `persistActivatedConfigVersion` sada bumpuje jednu reviziju (`ConfigRevision`) za primjene koje ne pišu `AppSetting` (routing/SLA/katalog/šabloni), a `settings` domenu ne bumpuje dvaput; revizija ulazi u audit metadata kao `configurationRevision` (aditivno). `ConfigurationInvalidationDispatcher` (interval 3 s, 25/tick, throw ⇒ outbox retry ⇒ dead-letter) čita reviziju **iz baze u trenutku dostave**, isprazni lokalne keševe **prije** objave i objavljuje `servicedesk:configuration:invalidated` (`{ version, originId, revision }` — bez sadržaja konfiguracije); neuspješna objava je neuspješna dostava, ne "poslano". Prijem ide kroz zajednički `subscribeRedisChannel` (fail-open, retry 30 s), odbija nepoznatu verziju poruke i ignoriše vlastiti `originId`. Kanal je brza staza; istina je outbox red + `ConfigRevision`, a TTL listinga (5 s) je posljednja linija. Dokaz: 34 nova unit testa + 4 integraciona na stvarnoj bazi (rollback ne ostavlja red, commit dostiže **drugu** instancu, neuspješna objava se vraća u retry); lokalno 88 suite / 525 testa zeleno.

**Status (W3.92, 2026-10-29): `-19` zatvoren.** [`478`](../implementation/478-w392-ba-config-versioning-19-audit-for-creates-reads-and-refusals.md).
Audit politika control planea je sada eksplicitna i izvršna. Četiri nove akcije: **`config_version.create`** (u **istoj** transakciji koja upisuje red, kroz `withinTransaction` hook — nema verzije bez autora), **`config_version.validate`** (presuda sa `valid`, `issueCount`, `status` i do 10 **kodova**, nikad poruka koje citiraju vrijednosti), **`config_version.content_read`** (`diff`, `apply_plan`, `import_preview` — sve što vraća sadržaj) i **`config_version.attempt_refused`** (`operation` + `reason` = kod koji je pozivalac dobio, za activate/rollback/shadow/validate/import/preview/export). Novi entity tip **`config_package`** daje paketu vlastiti identitet, jer odbijen import nema `ConfigVersion` red; bez `packageId` koristi se `sha256:` digest bajtova fajla. **Politika:** čitanje **sadržaja** je fail-closed (nema zapisa ⇒ nema konfiguracije), **odbijanje** je best-effort (pozivalac je već odbijen; pad zapisa se loguje, odgovor ostaje tačan 4xx), a **metadata čitanja** (`list`, `get`) se namjerno **ne** auditiraju — vraćaju činjenice o redu, ne vrijednosti, i njihov audit bi na pollingu zakopao zanimljive redove. Export i shadow ostaju pokriveni `W3.31`/`W3.64`. Dokaz: 5 novih testova u `config-version-audit.service.spec.ts` + 5 u `config-version-audit-context.spec.ts` + po 2 u `create-config-version-row.spec.ts` i `config-version-status-cas.spec.ts`, svi kroz **stvarni** `appendAuditLog` (registar + allowlista se izvršavaju u testu). Sljedeći po planu: **`-20`** (`W3.93`, test matrica).

**Status (W3.93, 2026-10-29): `-20` zatvoren.** [`479`](../implementation/479-w393-ba-config-versioning-20-test-matrix.md).
Compile-blokade su nestale u `W3.32`/`W3.33`; drugi dio nalaza je ostao tačan i pogoršao se — **59 spec fajlova** i nigdje zapisano koji dokazuje koju tvrdnju, a **19 od 36** kodova odbijanja nije bilo imenovano ni u jednom specu. Sada je dokaz **tabela koja se provjerava**: `config-versioning-test-matrix.ts` nosi **19 fraza** (10 iz §11 + `concurrency`/`fault`/`parity` + audit, odbijanja, matrica, API, retention) i **19 redova** sa `claim`, `specs` i **tačnim naslovom testa**; `config-versioning-test-matrix.spec.ts` čita fajlove s diska i pada na pet načina (obrisan spec, preimenovan test, spec-siroče, nemapirana fraza, neimenovan kod), sa sintetičkim testom za svaki. `config-versioning-refusals.spec.ts` imenuje **svih 36** kodova — 15 „raised" na funkciji koja odbija, 4 „mapped" na API granici (i to piše u naslovu testa). `config-versioning-authorization.spec.ts` zatvara „scoped/global auth" iz §11 čitanjem iste metadata koju čita guard. Dokaz: 53 suite / **386 testova** zeleno, 6 integracionih preskočeno bez Postgresa.

## 11. Testovi i E2E

Pokrenuto:

```bash
cd backend
npm test -- --runInBand --runTestsByPath $(find src/modules/config-versioning -name '*.spec.ts' -print | sort)
```

Rezultat: **1/4 suitea prošao, 3/4 compile-blocked; 5/5 izvršenih testova prošlo**. Zelen je status-ready pure suite. Package, validation i shadow suiteovi su blokirani nedostajućim `generated/prisma/enums` i nepotpunim `PrismaService` delegatima. Nije zabilježen assertion failure.

E2E 09 pokriva create, validate, shadow, UI, activate i rollback happy path. Ne pokriva scoped/global auth, validation disabled, dvije paralelne aktivacije, version race, missing catalog/template row, partial scope, apply failure/orphan rollback, unsigned/replayed package, post-apply parity ni cache consistency.

## 12. Pozitivni nalazi

1. Strict controller DTO i file-size limit.
2. Secret vrijednosti nisu u snapshotu niti packageu.
3. Environment-bound package settings su default-off.
4. Canonical checksum, HMAC i timing-safe verification.
5. Import je DRAFT-only i ne aktivira direktno.
6. Reference resolution i blocking report.
7. Aktivacija primjenjuje domene u jednoj DB transakciji.
8. Core activation audit/change-log je u istoj transakciji.
9. Change reason je obavezan za activate/rollback.
10. Routing replacement je atomaran.
11. Shadow sample je bounded na 200.
12. Svih 5 izvršenih testova je zeleno.

## 13. Registar nalaza

| ID                         | Severity | Nalaz                                                                                       | Status   |
| -------------------------- | -------- | ------------------------------------------------------------------------------------------- | -------- |
| BA-config-versioning-01    | P1       | ADMIN bez read permissiona dobija puni globalni privatni snapshot kroz list/get/diff        | zatvoreno |
| BA-config-versioning-02    | P1       | Scoped settings/import permission postaje globalna activate/rollback/import moć             | zatvoreno |
| BA-config-versioning-03    | P1       | Isključena validacija označava DRAFT validnim i dopušta neprovjeren destructive apply       | zatvoreno (W3.30, [427](../implementation/427-w330-ba-config-versioning-03-validation-always-gates-activation.md)) |
| BA-config-versioning-04    | P1       | Paralelna aktivacija nema lock/CAS ni DB invariant jednog ACTIVE reda                       | zatvoreno (W3.27, [424](../implementation/424-w327-ba-config-versioning-04-single-active-activation.md)) |
| BA-config-versioning-05    | P1       | Apply/rollback je nedokumentovan replace/upsert/skip hibrid i ACTIVE nije dokaz parityja     | zatvoreno (W3.28, [425](../implementation/425-w328-ba-config-versioning-05-per-domain-apply-parity.md)) |
| BA-config-versioning-06    | P1       | Konfigurisani scopes ne ograničavaju collect/apply; sve domene se i dalje primjenjuju        | zatvoreno (W3.29, [426](../implementation/426-w329-ba-config-versioning-06-scope-gated-collect-apply.md)) |
| BA-config-versioning-07    | P1       | Export sa settings.write može iznijeti privatne/environment-bound vrijednosti bez step-upa  | zatvoreno (W3.31, [428](../implementation/428-w331-ba-config-versioning-07-export-requires-identity-proof.md)) |
| BA-config-versioning-08    | P2       | nextVersionNumber je read-max race za create/import/rollback                                | zatvoreno (W3.32, [429](../implementation/429-w332-ba-config-versioning-08-10-identity-and-status-inside-transaction.md)) |
| BA-config-versioning-09    | P2       | Validate/status transition nema CAS i može vratiti stale status                             | zatvoreno (W3.32, [429](../implementation/429-w332-ba-config-versioning-08-10-identity-and-status-inside-transaction.md)) |
| BA-config-versioning-10    | P2       | Rollback DRAFT nastaje van apply transakcije i ostaje orphan nakon failurea                 | zatvoreno (W3.32, [429](../implementation/429-w332-ba-config-versioning-08-10-identity-and-status-inside-transaction.md)) |
| BA-config-versioning-11    | P2       | Catalog/forms/templates missing red se tiho preskače                                        | zatvoreno (W3.33, [430](../implementation/430-w333-ba-config-versioning-11-snapshot-rows-applied-or-refused.md)) |
| BA-config-versioning-12    | P2       | Shadow ne zapisuje SHADOW status, actor, rezultat ni acceptance threshold                   | zatvoreno (W3.64, [431](../implementation/431-w364-ba-config-versioning-12-shadow-evidence.md)) |
| BA-config-versioning-13    | P2       | Unsigned package potvrđuje isti operator; nema key ID/rotation/source allowlist/anti-replay | zatvoreno (W3.65, [432](../implementation/432-w365-ba-config-versioning-13-package-identity.md)) |
| BA-config-versioning-14    | P2       | Package parser nema granularne nested count/depth/size budžete                              | zatvoreno (W3.66, [433](../implementation/433-w366-ba-config-versioning-14-package-field-budgets.md)) |
| BA-config-versioning-15    | P2       | List/get/diff su nepaginirani i snapshotovi nemaju size/hash/corruption budget              | zatvoreno (W3.67, [434](../implementation/434-w367-ba-config-versioning-15-snapshot-integrity-and-pagination.md)) |
| BA-config-versioning-16    | P2       | Privatni snapshot se duplicira u ConfigVersion/change-log/importMeta bez retention matrice  | zatvoreno (W3.68, [435](../implementation/435-w368-ba-config-versioning-16-retention-matrix.md)) |
| BA-config-versioning-17    | P2       | Cache invalidation tokom apply transakcije nema dokaz cross-instance post-commit koherencije | zatvoreno (W3.69, [436](../implementation/436-w369-ba-config-versioning-17-post-commit-invalidation.md)) |
| BA-config-versioning-18    | P3       | Shadow sample zadnjih 200 tiketa nije stratifikovan ni coverage-mjeren                      | zatvoreno (W3.91, [477](../implementation/477-w391-ba-config-versioning-18-stratified-shadow-sample.md)) |
| BA-config-versioning-19    | P3       | Create/validate/shadow/failure i read/export audit politika nije potpuna                    | zatvoreno (W3.92, [478](../implementation/478-w392-ba-config-versioning-19-audit-for-creates-reads-and-refusals.md)) |
| BA-config-versioning-20    | P3       | Tri od četiri suitea compile-blockirana; nema concurrency/fault/parity test matrice         | zatvoreno (W3.93, [479](../implementation/479-w393-ba-config-versioning-20-test-matrix.md)) |

## 14. Ključne korekcije

- **01–02,07:** eksplicitni global control-plane permissions, SUPER_ADMIN/MFA step-up, read/export separation i scope rejection.
- **03:** validation uvijek obavezna; break-glass kao zaseban dual-control workflow.
- **04,08–10:** global activation lock, one-ACTIVE DB invariant, version/status CAS i transakcijski rollback creation.
- **05–06,11:** per-domain apply ugovor, scope-gated collect/validate/apply, preflight plan i post-apply recollect/hash parity.
- **12,18:** durable shadow evidence, stratifikovan sample, coverage i policy threshold.
- **13–14:** key IDs/rotation, trusted source/anti-replay, dual confirmation i granularni package budgets.
- **15, 16:** pagination/size/hash, retention/redaction sa legal holdom i creator anonymization matricom (`configContent`).
- **17:** isključivo post-commit cross-instance cache invalidation.
- **19–20:** kompletan security audit i regenerisan Prisma/real DB concurrency/failure/E2E dokaz.

## 14a. Isporuka `BA-config-versioning-18` (W3.91)

**Status: zatvoreno.** [`477`](../implementation/477-w391-ba-config-versioning-18-stratified-shadow-sample.md).
Uzorak više nije „zadnjih 200 tiketa" nego **stratifikovan izbor** od 200 iz prozora od 400 (`originUnitId | serviceId | priority` — tačno ulazi oba resolvera), round-robin po stratumima pa noviji prvo unutar njih, deterministički uz `id` kao tie-break. Pokrivenost je dio dokaza: `windowSize`, `strata`, `coveredStrata`, `ratio` i po-dimenzionalni omjeri (`ConfigShadowCoverage`), samo brojevi, nikad sadržaj tiketa. Novi prag `private.configVersioning.shadowMode.minCoverageRatio` (0–1, default **0** = bilježi, ne blokira) daje `reason: 'coverage'`; kapija ga primjenjuje i pri aktivaciji (409 `CONFIG_SHADOW_THRESHOLD_NOT_MET`), jer run iz starije verzije nema pokrivenost. Redoslijed razloga: `no-sample` → `coverage` → `mismatch-ratio`. Audit `config_version.shadow` prelazi na schema **v2** (`coverageRatio`, `coveredStrata`, `strata`). Bez migracije (`shadowResult` je JSON od `W3.64`). Dokaz: `shadow-sample.spec.ts` 10 + politika 4 nova + kapija 3 nova + run 2 nova; `jest config-versioning/audit-log/settings` **727 prošlo / 0 palo**, frontend 13/13 + prettier čist.

## 14b. Isporuka `BA-config-versioning-19` (W3.92)

**Status: zatvoreno.** [`478`](../implementation/478-w392-ba-config-versioning-19-audit-for-creates-reads-and-refusals.md).
Create i validate više nisu nevidljivi: kreiranje piše `config_version.create` unutar transakcije koja upisuje red (`withinTransaction` hook u `createConfigVersionRow`, pa retry numeracije ponavlja hook umjesto da duplira zapis), a `validate(id, actorUserId)` piše `config_version.validate` i kada je presuda **ne**. Čitanje sadržaja (`diff`, `apply_plan`, `import_preview`) piše `config_version.content_read`, a svaka odbijena mutacija `config_version.attempt_refused` sa kodom koji je pozivalac dobio. Entitet je `config_version` ili novi `config_package`; paket bez `packageId` dobija `sha256:` digest bajtova. Čitanje sadržaja je **fail-closed**, odbijanje **best-effort** (log + tačan 4xx), metadata čitanja se **ne** auditiraju. Nema migracije.

## 14c. Isporuka `BA-config-versioning-20` (W3.93)

**Status: zatvoreno.** [`479`](../implementation/479-w393-ba-config-versioning-20-test-matrix.md).
Matrica dokaza je kod, ne rečenica: 19 redova × 19 fraza, svaki red pokazuje na specove i na **tačan naslov testa**, a guard (`config-versioning-test-matrix.spec.ts`, 9 testova, 8 sintetičkih) pada kad dokaz nestane, kad se preimenuje, kad spec ostane siroče, kad fraza ostane nemapirana i kad kod odbijanja nije imenovan. `config-versioning-refusals.spec.ts` (19 testova) imenuje svih 36 kodova — 15 podignutih na funkciji, 4 mapirana na API granici (400/400/400/503, sloj u naslovu testa). `config-versioning-authorization.spec.ts` (15 testova) tvrdi klasnu read politiku, nasljeđivanje pet read ruta i override osam mutirajućih. Bez promjene produkcijskog koda i bez migracije.

## 15. Baseline score

| Presjek                      | Težina | Ocjena |
| ---------------------------- | -----: | -----: |
| A. Arhitektura i granice     |    10% |   5,00 |
| B. API i ugovori             |    12% |   4,20 |
| C. Auth/authz/scope          |    15% |   2,80 |
| D. Poslovna pravila/stanje   |    13% |   3,80 |
| E. Podaci/Prisma/transakcije |    13% |   3,40 |
| F. Sigurnost/privatnost      |    12% |   3,20 |
| G. Async/integracije         |     8% |   3,20 |
| H. Testovi/dokazivost        |    10% |   3,10 |
| I. Operativnost/perf.        |     7% |   4,00 |
| **Ukupno**                   | **100%** | **3,59/10** |

Ponderisani zbir je 3,590, zaokružen na **3,59/10**. Otvoreni P1 nalazi ograničavaju maksimum na 7,49.

## 16. Fazni plan

### Faza 0 — safety net

Scoped admin/read/export; validation off; dvije paralelne aktivacije; paralelni create/rollback; missing catalog/template; settings-only scope; apply failure; post-apply parity; cache cross-instance; adversarial package.

### Faza 1 — control-plane authorization

Global permissions, SUPER_ADMIN+MFA step-up, read/export separation, reason i dual-control za break-glass/unsigned/environment-bound operacije.

### Faza 2 — state machine i concurrency

Activation lock, one-ACTIVE invariant, DB version sequence, status/version CAS i rollback create+apply atomarnost.

### Faza 3 — truthful snapshot engine

Scope-gated collect/validate/apply, per-domain semantics, preflight plan, hard missing-row failure i post-apply recollect/hash parity.

### Faza 4 — package, cache i retention

Key rotation/source/replay policy, parser budgets, snapshot hash/size/pagination i privacy retention (`configContent`, W3.68) su izvršeni; ostaje post-commit cache invalidation.

### Faza 5 — finalni gate

Regenerisan Prisma client; sva 4 suitea; real Postgres concurrent activation/versioning, failure rollback, package fuzz, cache multi-instance i E2E 09 na finalnom SHA-u.

## 17. Acceptance i konačna presuda

1. Scoped assignment nikad ne daje globalni config read/write/export.
2. Nijedan snapshot se ne aktivira bez obavezne validacije ili auditiranog dual-control break-glassa.
3. DB garantuje tačno jedan ACTIVE config i monotoni unique version pod concurrencyjem.
4. `scopes` identično upravlja collect, validate, diff, apply i parity provjerom.
5. Apply ima eksplicitnu per-domain semantiku i ne smije tiho preskočiti expected row.
6. ACTIVE znači da post-apply recollect/hash odgovara snapshotu.
7. Rollback je atomaran i dokazivo vraća deklarisani state.
8. Package trust ima key rotation, source/replay policy i resource budgets.
9. Snapshot/replike imaju hash, size, retention, redaction i post-commit cache koherenciju.
10. Sva 4 suitea i concurrency/fault/parity/security E2E prolaze.

Modul ima vrijedan transakcijski, audit i package-integrity temelj, ali control-plane authorization, validation bypass, concurrent ACTIVE race i neistinit rollback/apply ugovor predstavljaju kritične enterprise prepreke. Iskren ponderisani baseline je **3,55/10**.
