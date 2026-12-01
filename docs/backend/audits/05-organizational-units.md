# Backend audit 05 — organizational-units

**Status:** audit završen  
**Datum:** 2026-10-22  
**Modul:** `backend/src/modules/organizational-units`  
**Baseline ocjena:** **6,71/10**  
**Nalazi:** 2 P1, 5 P2, 2 P3, 8 pozitivnih zapažanja  
**Implementacija:** nije započeta; korekcije čekaju završetak kompletnog backend audita

## 1. Executive summary

Modul ima dobro razloženu domensku logiku za hijerarhiju: normalizuje ime i DN, provjerava parent/DN odnos, blokira cikluse, transakcijski prepisuje putanje potomaka i zajedno s mutacijom piše audit. Delete prije brisanja provjerava širok skup zavisnosti, dijeli advisory lock sa invariantom posljednjeg SuperAdmina i upozorava kada cascade uklanja scoped role assignmente. DTO granice za ime, DN i opcionalne atribute su uglavnom eksplicitne.

Najveći problem je authorization granica. Sve mutacije i detaljni readovi zahtijevaju samo role key `ADMIN`; ne provjeravaju OU permission niti scope aktera. Scoped ADMIN zato može globalno kreirati, premjestiti, preimenovati i brisati OU-ove, mapirati bilo kojeg korisnika — uključujući mete iz drugog OU-a — i cascade ukloniti role assignmente izvan vlastitog scopea. Ovo je isti sistemski obrazac kao `BA-users-01`, ali sa dodatnim uticajem na samu authorization topologiju.

Drugi P1 je distribuirana zastarjelost authorization kataloga. `ouPath` je sigurnosno relevantan za descendant scope odluke, a rename/reparent mijenja putanje cijelog podstabla. Mutacija invalidira samo in-process `WeakMap`; druge instance mogu do 60 sekundi koristiti stare putanje. Premještanje podstabla iz OU A u OU B zato može privremeno ostaviti pristup akteru scoped na A.

Hijerarhijske provjere i skup potomaka čitaju se prije write transakcije bez revision/lock ugovora. Konkurentni rename/reparent može izgubiti izmjenu ili ostaviti parent, `ouPath` i DN izvedene iz različitih snapshotova. Case-insensitive DN identitet provjerava se aplikacijski, ali DB unique je case-sensitive, pa konkurentni case-varijantni inserti mogu oba uspjeti.

## 2. Scope i inventar

| Metrika                    |                                              Vrijednost |
| -------------------------- | ------------------------------------------------------: |
| TypeScript fajlovi         |                                                      54 |
| Produkcijski fajlovi       |                                                      43 |
| Spec fajlovi               |                                                      11 |
| Produkcijske linije        |                                                   1.987 |
| Kontroleri                 |                                                       1 |
| Servisi                    |                                                       1 |
| Direktne module zavisnosti | `authentication`, `authorization`, `audit-log`, `users` |

Pregledane povezane površine:

- Prisma `OrganizationalUnit` i sve direktne OU relacije;
- `User.organizationalUnitId`, `UserRole.organizationalUnitId` i SuperAdmin invariant;
- authorization scope loader/evaluator i 60-sekundni scope catalog cache;
- directory-sync materialization/manual catalog delete;
- policy-pack target invalidacija;
- groups/users administracijski tokovi;
- E2E 07, 10, 38, 41, 42 i 44 te svih 11 direktnih spec fajlova.

## 3. Arhitektura i lifecycle

### 3.1. Create

1. Ime, DN i opcionalni atributi se normalizuju.
2. Parent se učitava i DN mora biti potomak parent DN-a.
3. `ouPath` se izvodi iz parent patha i imena.
4. Aplikacijska provjera traži case-insensitive DN ili identičan path konflikt.
5. OU i audit zapis commitaju u istoj transakciji.
6. Lokalni scope cache se invalidira nakon commita.

### 3.2. Rename/reparent/update

- trenutno stanje, parent graph, novi parent, svi potomci i konflikti čitaju se prije write transakcije;
- potomci se određuju preko `ouPath startsWith currentPath/`;
- novi path i DN svakog potomka računaju se u memoriji;
- root i potomci se ažuriraju sekvencijalnim `UPDATE` pozivima u jednoj transakciji;
- audit bilježi promijenjena root polja i samo broj pogođenih potomaka;
- nema hierarchy revisiona, row/advisory locka ni ponovne provjere snapshotova unutar transakcije.

### 3.3. User mapping

`PUT /organizational-units/user-mappings` direktno mijenja korisnikov home OU, u istoj transakciji piše `user.updated` audit, zatim best-effort invalidira principal context. Ne provjerava target hijerarhiju, directory ownership, source/destination scope niti vlastito premještanje. Home OU utiče na policy-pack nasljeđivanje i authorization kontekst.

### 3.4. Delete

Delete pod SuperAdmin advisory lockom:

- učitava OU;
- paralelno broji djecu, mapirane korisnike, grupe, assete, promjene, knowledge sadržaj, probleme, routing/SLA/report resurse i tikete;
- blokira brisanje kada postoje navedene zavisnosti;
- blokira cascade koji bi uklonio posljednji aktivni SuperAdmin assignment;
- čita pogođene `UserRole` redove, briše OU i auditira operaciju u istoj transakciji;
- DB cascade uklanja scoped role assignmente, a API vraća warning;
- poslije commita best-effort invalidira pogođene principale.

## 4. API/guard/scope matrica

| Ruta                                      | Guard/role                    | Scope kontrola                                | Podaci/efekat                                               |
| ----------------------------------------- | ----------------------------- | --------------------------------------------- | ----------------------------------------------------------- |
| `GET /organizational-units/tree`          | session + USER/AGENT/ADMIN/SA | nema; globalno stablo                         | vraća DN, path, company, department i parent za sve OU-ove  |
| `POST /organizational-units`              | session + ADMIN/SA            | nema parent/destination provjere              | kreira OU bilo gdje                                         |
| `GET /organizational-units/:id`           | session + ADMIN/SA            | nema                                          | OU, direktna djeca i svi direktno mapirani useri s e-mailom |
| `GET /organizational-units/:id/users`     | session + ADMIN/SA            | nema                                          | globalni user-directory segment                             |
| `PATCH /organizational-units/:id`         | session + ADMIN/SA            | nema source/destination provjere              | rename/reparent i rewrite podstabla                         |
| `DELETE /organizational-units/:id`        | session + ADMIN/SA            | nema                                          | briše OU i cascade role assignmente                         |
| `PUT /organizational-units/user-mappings` | session + ADMIN/SA            | nema actor/target/source/destination provjere | premješta bilo kojeg usera ili ga odvaja od OU-a            |

Class-level `RequireRoles(ADMIN)` radi kao role-key provjera; nema `RequirePermissions`, `OuAccessGuard`, resource resolver ni SuperAdmin-only ograničenje za promjenu authorization topologije.

**Stanje nakon W2.9 (2026-11-24):** tabela iznad opisuje stanje u vrijeme audita. Od paketa W2.9 control-plane rute nose
`OuAccessGuard` + `RequirePermissions(organizationalUnit.manage)` + `RequireOrganizationalUnitScope`, a `tree` se
suzi na manage scope aktera — vidi dodatak u §7 i [`340-w29-ou-control-plane-scope.md`](../implementation/340-w29-ou-control-plane-scope.md).

## 5. Podaci, transakcije i concurrency

- `distinguishedName` i `ouPath` imaju DB unique ograničenja.
- DN semantika u aplikaciji je case-insensitive, ali PostgreSQL `String @unique` je uobičajeno case-sensitive.
- Parent FK je `Restrict`; ciklus se sprečava samo aplikacijskom graph provjerom.
- User home-OU FK je `Restrict`, dok je scoped `UserRole` OU FK `Cascade`.
- Create/update/delete domen zapis i audit su atomski.
- Delete dijeli lock sa role/deactivation/delete SuperAdmin tokovima.
- Hierarchy update nema zajednički lock sa drugim create/update/reparent/directory-sync operacijama.
- Descendant rewrite izvodi N pojedinačnih updatea; velika podstabla produžavaju transakciju i lock vrijeme.
- Delete blocker countovi i role-assignment snapshot nastaju pod default isolationom bez eksplicitnog hierarchy/resource lock ugovora.
- Principal invalidacija i scope-cache invalidacija nisu durable dio commita.

## 6. Identity-provider i DN analiza

Parser prihvata jednostavne comma-separated RDN segmente sa ograničenim attribute-type katalogom. Ne implementira RFC 4514 escaping:

- `split(',')` ne razlikuje escaped zarez;
- nema parsera za quoted/escaped vrijednosti, hex escape ni multi-valued RDN;
- DN rewrite koristi string suffix;
- case se čuva, dok se duplicate precheck poredi lower-case;
- API DN limit je 1.024 znaka, ali prepisani descendant DN se ponovo ne validira prema istom limitu.

Ovo može biti dovoljno za trenutno generisane jednostavne fixturee, ali nije neutralno prema realnim Entra/AD/LDAP DN-ovima. Directory-sync modul direktno materijalizuje povezane podatke i mora dijeliti isti kanonski DN ugovor; konačni provider zaključak dodatno se provjerava u modulu 35.

## 7. Privilege-escalation analiza

### Horizontalna eskalacija

Scoped ADMIN iz OU A može:

- čitati user e-mailove OU B;
- kreirati dijete u OU B;
- premjestiti/preimenovati OU B ili ga premjestiti pod A;
- mapirati korisnika B u A, izvan OU-a ili u treći scope;
- obrisati prazan OU B i cascade ukloniti njegove role assignmente.

Nema razlike između globalnog i scoped ADMIN assignmenta na ovim rutama.

### Vertikalna i topološka eskalacija

Direktan grant `SUPER_ADMIN` ne postoji u ovom modulu, a posljednji SuperAdmin assignment je zaštićen pri deleteu. Ipak, promjena OU topologije mijenja značenje postojećih descendant-scoped grantova bez role mutation audita. Neovlašteni ADMIN može premjestiti resursno podstablo pod svoj scope ili korisnika u OU čiji policy pack/administrativni tok nije predviđen za njega. Stari scope cache na drugoj instanci produžava prethodna prava nakon legitimnog premještanja.

### Implementacijski dodatak — W2.9, 2026-11-24

`BA-organizational-units-01` je zatvoren u [`340-w29-ou-control-plane-scope.md`](../implementation/340-w29-ou-control-plane-scope.md): control plane OU-a više ne visi o imenu role. Šest ruta nosi `OuAccessGuard`, eksplicitnu permissionu **`organizationalUnit.manage`** i OU scope lokator (`parentId` za kreiranje, `organizationalUnitId` za detalj, korisnike, izmjenu, brisanje i mapiranje), a dvije operacije koje ruta ne vidi imaju **drugu provjeru u servisu**: OU iz koje korisnik izlazi (`PUT /user-mappings`) i destinacija premještanja (`PATCH` sa `parentId`, gdje `null` traži globalni grant). `GET /tree` ostaje dostupan svim rolama, ali se za aktere sa manage permissionom sužava na njihovo podstablo — vidljiva OU bez vidljivog parenta postaje korijen. Unscoped assignment je jedini globalni grant (`globalOrganizationalUnitPermissionKeys`), pa „install administrator” zadržava puni pristup, a scoped ADMIN ne može čitati tuđi detalj ni e-mailove, kreirati pod tuđim parentom, premjestiti tuđe podstablo, mapirati tuđeg korisnika ni obrisati tuđu OU. Out-of-scope pristup je **403 `FORBIDDEN`** bez imena i puta OU-a. SuperAdmin bypass ostaje request-auditiran kroz `authorizeHttpExecution`.

Granica: `BA-organizational-units-06` (globalni tree read za role bez manage permissione) ostaje otvoren; `-02` (cross-instance scope cache) i `-03`/`-04` nisu dirani; `BA-users-01` je isti uzrok u modulu korisnika i čeka `W2.10`.

### Implementacijski dodatak — W2.11, 2026-11-24

`BA-organizational-units-02` je zatvoren u [`342-w211-ou-catalog-revision.md`](../implementation/342-w211-ou-catalog-revision.md): procesni keš `(id, ouPath)` više ne visi o lokalnoj invalidaciji. Uveden je singleton `OrganizationalUnitCatalogRevision` (migracija `20271202120000_organizational_unit_catalog_revision`), koji svaki topološki write bumpuje **u istoj transakciji**, a keš koristi snapshot samo dok se revizija poklapa. Kad revizija ne može da se pročita, keš se ne koristi — čita se baza, pa zastario scope nije moguć čak ni uz neuspio upit. Bump se izvršava u create/update/delete OU-a i u direktorijumskoj materijalizaciji; policy-pack binding ga namjerno ne dira jer ne mijenja `(id, ouPath)`. Cijena je jedan `SELECT` po PK-u po zahtjevu koji koristi OU scope, umjesto cijele tabele u dizajnu bez keša.

Granica: `-03` (konkurentni hierarchy updatei) i `-05` (best-effort principal invalidacija) ostaju otvoreni; `BA-groups-02` (actor-group keš) je ista klasa problema u drugom modulu.

### Implementacijski dodatak — W2.11b (perf), 2026-10-29

Revizijska provjera iz `W2.11` plaćala je **jedan dodatni `SELECT` po zahtjevu** koji čita OJ scope, pa je Perf smoke pao (`db_queries_per_request` 2,592 prema kapiji 2,1; `/tickets` 3,211 prema 2,470). U [`345-w211b-ou-revision-request-fusion.md`](../implementation/345-w211b-ou-revision-request-fusion.md) revizija je **fuzovana** u durable čitanje sesije koje `SessionRevocationStore.check()` ionako izvršava na svakom autentifikovanom zahtjevu: jedan statement nosi `UserSession ⋈ User` i scalar subquery na singleton reviziju, a vrijednost se objavljuje u request scope za keš kataloga. Acceptance je nepromijenjen — provjera ostaje po zahtjevu, bez TTL-a i bez događaja; zahtjev koji započne nakon commita reparenta čita novu reviziju u prvom statementu. `W2.11` bump ugovor (ista transakcija kao topološki write) i fail-closed fallback nisu dirani.

## 8. Testovi i izvršeni gateovi

### 8.1. Postojeći dokazi

Jedanaest spec fajlova pokriva:

- DN normalizaciju;
- create/update/reparent i kružnu hijerarhiju;
- provider-independence in-memory adapter;
- user mapping;
- delete blockere i error mapiranje;
- posljednjeg SuperAdmina;
- controller guard metadata.

E2E 38 kreira i briše OU A/B kao SuperAdmin i detaljno testira scoped pristup grupama. Ne pokušava OU create/update/delete/mapping kao scoped ADMIN. Drugi E2E testovi tree endpoint uglavnom koriste kao prerequisite; nema multi-instance cache, concurrent reparent ili real-DN compatibility testa.

### 8.2. Lokalni rezultat

```bash
npx jest --runInBand src/modules/organizational-units
```

Rezultat:

- **11 suiteova otkriveno**;
- **3 suitea prošla**;
- **19/19 izvršenih testova prošlo**;
- **8 suiteova nisu kompajlirana** zbog nedostajućeg generated Prisma klijenta/enuma i posljedičnih `PrismaService` type grešaka.

Ovo nije zeleni gate. Blokada je isti checkout reproducibility problem evidentiran u modulima 01–04.

## 9. Pozitivni nalazi

1. Create/update/delete domenska promjena i audit zapis commitaju zajedno.
2. Parent DN, self-parent i ciklična hijerarhija imaju eksplicitne domenske greške.
3. Rename/reparent transakcijski prepisuje path i DN cijelog pronađenog podstabla.
4. DB unique ograničenja štite tačan DN i path duplikat.
5. Delete ima širok, strukturiran blocker izvještaj umjesto slijepog cascade brisanja poslovnih resursa.
6. Posljednji aktivni lokalni SuperAdmin assignment je zaštićen zajedničkim advisory lockom.
7. Cascade role removal vraća warning i auditira broj/pogođene user ID-eve.
8. DTO ima whitelist/forbid režim te razumne limite za ime, DN i opcionalne atribute.

## 10. Registar nalaza

| ID                         | Severity | Naslov                                                                               | Status   | Veličina |
| -------------------------- | -------- | ------------------------------------------------------------------------------------ | -------- | -------- |
| BA-organizational-units-01 | P1       | OU control plane ignoriše actor OU/service scope i target hijerarhiju                | zatvoreno (W2.9, [340](../implementation/340-w29-ou-control-plane-scope.md)) | L        |
| BA-organizational-units-02 | P1       | Cross-instance stale `ouPath` cache privremeno zadržava pogrešan authorization scope | zatvoreno (W2.11, [342](../implementation/342-w211-ou-catalog-revision.md)) | L        |
| BA-organizational-units-03 | P2       | Konkurentni hierarchy updatei nisu serijalizovani niti revision-guarded              | zatvoreno (W2.59) | L        |
| BA-organizational-units-04 | P2       | Case-insensitive DN identitet nije enforcean u bazi                                  | zatvoreno (W2.58, [399](../implementation/399-w258-ba-organizational-units-04-dn-case-identity.md)) | M        |
| BA-organizational-units-05 | P2       | Principal invalidacija nakon mapping/deletea je optional i best effort               | zatvoreno (W2.60, [402](../implementation/402-w260-ba-organizational-units-05-principal-invalidation.md)) | M        |
| BA-organizational-units-06 | P2       | Globalni tree read izlaže internu LDAP/topološku metadata svim korisnicima           | zatvoreno (W2.36, [371](../implementation/371-w236-ba-organizational-units-06-tree-shape.md)) | M        |
| BA-organizational-units-07 | P2       | DN parser/rewrite ne podržava realni RFC 4514 skup                                   | zatvoreno (W2.37, [374](../implementation/374-w237-ba-organizational-units-07-rfc4514.md)) | M        |
| BA-organizational-units-08 | P3       | Tree/detail/user read i descendant rewrite nemaju operativne granice                 | zatvoreno (W2.63, [405](../implementation/405-w263-ba-organizational-units-08-operative-bounds.md)) | M        |
| BA-organizational-units-09 | P3       | No-op PATCH piše update i audit bez stvarne promjene                                 | zatvoreno (W2.64, [406](../implementation/406-w264-ba-organizational-units-09-noop-patch.md)) | S        |

## 11. Detaljni nalazi

### BA-organizational-units-01 — Scope-blind OU control plane

- **Dokaz:** controller koristi samo `SessionAuthenticationGuard`, `RoleGuard` i `RequireRoles(ADMIN)`. Niti jedna ruta ne učitava actor scope; mapping ne provjerava target user hijerarhiju; update ne provjerava source i destination parent scope.
- **Uticaj:** scoped ADMIN dobija globalnu kontrolu nad OU topologijom, user home-OU mappingom i cascade role assignmentima. To je horizontalna eskalacija i indirektna promjena značenja autorizacijskih grantova.
- **Korekcija:** eksplicitni OU manage permission i resource resolver; provjeriti source i destination podstablo; user mapping mora provjeriti actor→target hijerarhiju i oba OU scopea; topološke globalne operacije po potrebi ograničiti na SuperAdmin.
- **Acceptance:** OU A/B E2E potvrđuje da scoped ADMIN ne može čitati detalj/user PII niti mutirati B, premjestiti B pod A ili mapirati B korisnika; SuperAdmin bypass je request-auditiran.
- **Owner:** organizational-units + authorization/users owner.
- **Veza:** isti sistemski uzrok kao `BA-users-01`.

### BA-organizational-units-02 — Lokalna invalidacija sigurnosno relevantnog path kataloga

- **Dokaz:** `ouPath` određuje descendant scope. Mutacije zovu globalnu funkciju koja resetuje samo memorijski `WeakMap` trenutnog procesa; druge instance zadržavaju katalog do `SCOPE_CACHE_OU_TTL_MS`, default 60 s.
- **Scenarij:** podstablo se premjesti iz A u B. Instanca koja nije obradila write i dalje vidi stari `/A/...` path i odobrava A-scoped akteru pristup resursu sada u B.
- **Uticaj:** privremeni cross-OU unauthorized access nakon sigurnosno relevantne topološke promjene.
- **Korekcija:** distribuirani OU revision/event; odluka mora porediti revision ili koristiti cache sa cross-instance pub/sub invalidacijom i fail-closed ponašanjem za kritične move/delete operacije.
- **Acceptance:** dvije instance sa zagrijanim cacheom; nakon reparenta nijedna ne dozvoljava stari scope na prvom narednom zahtjevu, uključujući event-delivery fault.
- **Status (W2.11, 2026-11-24):** zatvoreno. Keš sada pamti dijeljenu reviziju iz `OrganizationalUnitCatalogRevision`,
  koja se bumpuje u istoj transakciji kao topološki write; snapshot se koristi samo dok se revizija poklapa, a
  nečitljiva revizija znači „bez keša” (nikad zastario scope). Baza je kanal invalidacije, pa event-delivery fault ne
  postoji kao način kvara. Detalji: [`342-w211-ou-catalog-revision.md`](../implementation/342-w211-ou-catalog-revision.md).
- **Owner:** authorization/platform + organizational-units owner.

### BA-organizational-units-03 — Stale-snapshot hierarchy rewrite

- **Dokaz:** current, parent graph, potomci i konflikti čitaju se prije `$transaction`; transakcija ne zaključava hijerarhiju niti potvrđuje `updatedAt`/revision. Potomci se zatim slijepo updateuju iz ranijeg snapshot-a.
- **Scenarij:** dva requesta istovremeno reparentuju ancestor i descendant ili preimenuju isti ancestor. Oba prođu cycle/conflict provjere; kasniji write može vratiti path/DN iz prvog snapshot-a uz parent iz drugog toka.
- **Uticaj:** izgubljena izmjena, parent/path/DN nekonzistentnost i pogrešne authorization descendant odluke.
- **Korekcija:** hierarchy-wide advisory/revision lock ili serializable/CAS protokol; sve provjere i descendant snapshot ponoviti u transakciji; detektovati stale revision umjesto overwritea.
- **Acceptance:** matrica paralelnih ancestor/descendant rename/reparent operacija završava jednim validnim ishodom i eksplicitnim stale konfliktom za drugi.
- **Owner:** organizational-units/data owner.
- **Zatvoreno (W2.59, 2026-12-01):** [401](../implementation/401-w259-ba-organizational-units-03-hierarchy-serialization.md). Svaki
  pisac hijerarhije (create, update/reparent, delete, create sa directory ekrana, LDAPS apply po redu plana) uzima
  **transaction-scoped** `pg_advisory_xact_lock` nad jednim ključem stabla prije prvog čitanja/upisa u transakciji, pa
  se rewrite podgrane nikad ne ukršta sa drugim piscem. Redoslijed sam po sebi ne bi sačuvao odluku operatora, zato
  `update` nosi **snapshot** (red OJ-a, parent, skup potomaka po `id`+`updatedAt`) i odbija izmjenu kao
  `STALE_HIERARCHY_SNAPSHOT` (409) ako to stanje više nije commitovano; dostupnost putanje/DN-a se uz to odlučuje
  **još jednom pod lockom**, jer je sestrinska podgrana mogla zauzeti putanju tokom čekanja. Create ponovo izvodi
  `ouPath` iz commitovanog parenta. Dokaz: `organizational-unit-hierarchy-serialization.spec.ts` **9**, real-Postgres
  `organizational-unit-hierarchy-concurrency.integration.spec.ts` **2** (lock stvarno blokira; tri paralelna pisca →
  bar jedan uspjeh, nijedna greška koja nije stale-konflikt, konzistentna podgrana), `apply-directory-sync-plan.spec.ts`
  **7**, ekran **7**. Nema migracije. **Granica:** LDAPS apply i dalje piše apsolutne vrijednosti iz plana — lock
  garantuje konzistentne redove, ali prioritet plan-vs-stablo ostaje otvoreno pitanje, zapisano u 401 §4.

### BA-organizational-units-04 — DN case identitet zavisi od racea

- **Dokaz:** precheck koristi Prisma `mode: insensitive`, ali schema ima obični case-sensitive `@unique`. Precheck je izvan write transakcije.
- **Scenarij:** paralelno kreiranje `OU=Sales,DC=local` i `ou=sales,dc=local` oba vidi slobodan identitet i oba se upisuju jer DB stringovi nisu isti.
- **Uticaj:** dva semantički ista directory identiteta, nedeterministički sync/link i konflikt pri kasnijoj normalizaciji.
- **Korekcija:** DB-enforced kanonski DN key/hash ili PostgreSQL lower-expression unique index/citext, uz migracijski collision report.
- **Acceptance:** case-varijantni konkurentni create/update ostavlja tačno jedan kanonski identitet i stabilnu domensku conflict grešku.
- **Owner:** organizational-units/directory/data owner.
- **Zatvoreno (W2.58, 2026-12-01):** [399](../implementation/399-w258-ba-organizational-units-04-dn-case-identity.md). Izabran je
  PostgreSQL **expression index** `OrganizationalUnit_distinguishedName_lower_key` nad `lower("distinguishedName")`, ne nova
  kolona: indeks ne zavisi od toga kojim putem red nastaje (servis, directory sync, CLI, seed) i ne može se zaobići
  zaboravljenim upisom ključa, a `lower()` je isti ključ koji precheck već poredi. Migracija prije kreiranja indeksa
  imenuje svaki kolizijski skup i **prekida se** (tiha normalizacija tuđih podataka nije posao migracije). `P2002`
  se mapira na `DUPLICATE_DISTINGUISHED_NAME` bez obzira na to da li Prisma javi ime indeksa, listu kolona ili jedan
  string. `ouPath` nije odvojeno pokriven jer se izvodi iz imena, pa je varijanta već blokirana kroz DN — pregledana
  odluka. Dokaz: novi `throw-if-unique-constraint-violated.spec.ts` **7** i real-Postgres
  `organizational-unit-dn-case-identity.integration.spec.ts` **3** (paralelni create ostavlja tačno jedan red).
  Lokalno `organizational-units` **20 suite / 112 testova**, migration policy 132/132, `db:validate` i `build` zeleni;
  integracijski spec se lokalno preskače (nema baze), pa je njegov dokaz CI. `BA-organizational-units-03` ostaje
  otvoren: stabilan ključ nije serijalizacija rewritea hijerarhije.

### BA-organizational-units-05 — Principal invalidacija nije pouzdana

- **Dokaz:** invalidator u servisu je `@Optional`; mapping i delete ga zovu poslije commita u `try/catch` koji guta grešku. Nema retry/outboxa.
- **Uticaj:** korisnik nakon OU mappinga može do TTL-a zadržati stari home-OU/policy/authz kontekst; cascade role revoke nakon deletea može privremeno ostati efektivan.
- **Korekcija:** obavezan produkcijski invalidator, durable outbox/retry i DB revision provjera na zahtjevu.
- **Acceptance:** cache/Redis fault nakon mappinga ili deletea ne ostavlja stari grant/policy efektivnim.
- **Owner:** organizational-units + authorization/platform owner.
- **Veza:** specijalizacija `BA-authorization-01`.
- **Status (W2.60, 2026-12-01):** zatvoreno. [`402`](../implementation/402-w260-ba-organizational-units-05-principal-invalidation.md).
  `User.authzVersion` se bumpuje **u transakciji** koja mijenja stanje (mapping; delete sa kaskadom rola; rename/reparent;
  manual katalog delete), pa loader na svakom pogotku keša odbija payload sa starom verzijom — bez Redisa i bez invalidatora.
  Uz to se u istoj transakciji upisuje `cache.invalidate.authz.organizational-unit` poruka, a **obavezan** provider
  `OrganizationalUnitPrincipalInvalidationDispatcher` je dostavlja sa retry/backoff/dead-letter; servis samo **objavljuje**
  commitovane verzije (`notifyUserChanged`), nikad ne bumpuje drugi put. Dokaz: unit **6**, dispatcher **5**, real-Postgres
  integracija **5** (uključujući: keširani kontekst starog OU-a se ne servira nakon mappinga), `jest organizational-units|directory-sync`
  **261**, `install|policy-packs|users|rbac|groups|principal-context|authorization` **954**. Nema migracije.
  **Granica:** `BA-directory-sync-14` (LDAPS materijalizacija i full sync) ostaje otvoren i dalje zove `invalidateUsers`
  poslije commita — ista klasa, drugi nalaz.

### BA-organizational-units-06 — Preširok tree response

- **Dokaz:** `GET /tree` je dostupan USER ulozi i vraća puni `OrganizationalUnitResponse`: DN, `ouPath`, company, department, parent i timestampove za cijelu organizaciju.
- **Uticaj:** svaki autentifikovani račun dobija LDAP naming/topology i organizacijsku metadata koja nije nužna za običan OU selector; kompromitovani low-privilege račun lakše mapira infrastrukturu.
- **Korekcija:** javni minimalni tree DTO (`id`, display label i potrebna parent struktura), actor-visible filtriranje gdje poslovni tok dopušta, a puni DN/admin detalji na privilegovanoj ruti.
- **Acceptance:** USER tree response ne sadrži DN/internal path/department metadata i ne uključuje nedostupne grane prema dogovorenoj politici.
- **Owner:** organizational-units/security owner.

### BA-organizational-units-07 — DN ugovor nije provider-neutralan

- **Dokaz:** parser radi `split(',')`, rewrite radi string suffix, nema escaped separators/multi-valued RDN/hex pravila, a descendant rewrite ne ponavlja length validaciju.
- **Uticaj:** validan realni LDAP DN može biti odbijen ili pogrešno rastavljen; rename može proizvesti vrijednost izvan API ugovora; manual i synced katalog mogu imati različitu semantiku.
- **Korekcija:** standardni RFC 4514 parser/serializer i jedan canonical comparison key za manual/sync tokove; eksplicitno dokumentovati podržani subset ako puna podrška nije cilj.
- **Acceptance:** fixturei sa escaped comma/plus/backslash, Unicode, case varijantama i maksimalnim descendant rewriteom prolaze deterministički ili dobijaju dokumentovanu provider grešku.
- **Owner:** organizational-units + directory-sync owner.

### BA-organizational-units-08 — Neograničeni read/rewrite trošak

- **Dokaz:** tree učitava cijelu tabelu i rekurzivno je sastavlja; detail i list-users vraćaju sve direktne korisnike; update učitava sve potomke i izvršava jedan UPDATE po potomku. Nema depth/node/user limita ni paginacije.
- **Uticaj:** velika ili zlonamjerno duboka hijerarhija povećava memory/stack rizik, response veličinu i trajanje write transakcije/lockova.
- **Korekcija:** dokumentovani hierarchy limiti, paginacija user liste, minimalni/lazy tree model i set-based/batched subtree rewrite sa budžetom.
- **Acceptance:** maksimalno podržano stablo i veliki OU imaju izmjerene latency/response/transaction granice; zahtjev iznad limita kontrolisano pada.
- **Owner:** organizational-units/platform owner.
- **Status (W2.63, 2026-12-03):** zatvoreno. [`405`](../implementation/405-w263-ba-organizational-units-08-operative-bounds.md).
  `organizational-unit.limits.ts` imenuje granice (stablo 2000, rewrite 1000, stranica korisnika 50/100, preview detalja 50).
  Tree readeri traže `limit + 1` i iznad granice vraćaju `TREE_TOO_LARGE` (409) umjesto da sastave cijelu tabelu.
  `GET /:id/users` je stranica `{items,total,hasMore,nextCursor}` sa keyset cursorom vezanim za jedinicu (`filterKey`,
  tuđi kursor je 400), a detalj nosi 50 korisnika + stvarni `userCount`. Rewrite potomaka se odbija kao
  `SUBTREE_TOO_LARGE` (409) **prije** tree-wide locka, pa nijedan zahtjev ne drži hijerarhiju pod nepoznatom dužinom
  writea. Dokaz: `organizational-unit-bounds.spec.ts` **11**, `organizational-unit-rewrite-budget.spec.ts` **2**,
  real-Postgres `organizational-unit-user-paging.integration.spec.ts` **2**, `jest organizational-units|authorization`
  **346**, frontend `organizational-units-api.spec.ts` **5** + `load-directory.spec.ts` **4**. Nema migracije; ruta
  nema novi put (`take`/`cursor` su parametri postojeće).

### BA-organizational-units-09 — No-op audit šum

- **Dokaz:** update uvijek izvršava root `update` i piše `organizationalUnit.updated`, čak i kada je `changedFields` prazan; metadata tada sadrži prazne before/after objekte.
- **Uticaj:** nepotrebno mijenja `updatedAt`, invalidira cache i stvara audit zapis koji izgleda kao promjena bez sadržaja.
- **Korekcija:** eksplicitno vratiti postojeći detalj bez writea/audita ili auditirati zasebnu idempotentnu/no-op odluku samo ako je to compliance zahtjev.
- **Acceptance:** identičan PATCH ne mijenja `updatedAt`, ne piše change audit i ne invalidira katalog.
- **Owner:** organizational-units owner.
- **Status (W2.64, 2026-12-03):** zatvoreno. [`406`](../implementation/406-w264-ba-organizational-units-09-noop-patch.md).
  `changedFields` se sada računa prije provjera dostupnosti identiteta, prije čitanja potomaka i prije transakcije; kad je
  prazan, funkcija vraća trenutni detalj **bez** `update`-a, bez locka, bez `organizationalUnit.updated` audita i bez bumpa
  kataloške revizije. Wire ugovor nepromijenjen (200 + detalj), a validacija i 404 ostaju ispred odluke. Dokaz: unit
  `update-organizational-unit.noop.spec.ts` **5**, real-Postgres `organizational-unit-update-noop.integration.spec.ts`
  **2**, `jest organizational-units|authorization|directory-sync` **480**.

## 12. Baseline score

| Presjek                  |   Težina | Ocjena | Ponderisano | Obrazloženje                                                                     |
| ------------------------ | -------: | -----: | ----------: | -------------------------------------------------------------------------------- |
| Arhitektura              |      10% |   7,70 |        0,77 | dobro razloženi helperi; distribuirani lifecycle nije zatvoren                   |
| API i ugovori            |      12% |   7,20 |        0,86 | dobri DTO limiti; preširok tree i bez paging/depth ugovora                       |
| AuthN/AuthZ/scope        |      15% |   5,10 |        0,77 | role guard postoji; globalni scoped-ADMIN control plane i stale scope            |
| Poslovna pravila         |      13% |   8,00 |        1,04 | jaka hijerarhijska pravila i delete blockeri; target pravila nedostaju           |
| Podaci i transakcije     |      13% |   6,60 |        0,86 | atomic audit i unique osnova; race/CAS/case problem                              |
| Sigurnost i privatnost   |      12% |   6,20 |        0,74 | topologija i DN metadata preširoki; scope prozor visokog uticaja                 |
| Async/integracije        |       8% |   6,10 |        0,49 | sync integracije invalidiraju lokalno; nema distribuiranog/durable signala       |
| Testovi                  |      10% |   7,00 |        0,70 | dobra helper pokrivenost; nema ključnih scope/concurrency/multi-instance testova |
| Operativnost/performance |       7% |   6,90 |        0,48 | strukturirani blocker warning; neograničeni tree/rewrite i audit šum             |
| **Ukupno**               | **100%** |        | **6,71/10** | dva P1 nalaza ograničavaju baseline                                              |

Ocjena **6,71/10** je direktni ponderisani rezultat bez kvalitativnog ili ručnog podizanja. Jake hijerarhijske primitive i transakcijski audit već su uračunati u odgovarajuće presjeke; dva P1 nalaza ostaju potpuno reflektovana u AuthZ/scope i sigurnosnoj ocjeni.

## 13. Fazni plan popravki

### Faza 0 — safety net

- scoped ADMIN OU A/B E2E za svaki endpoint i user mapping;
- dvije instance sa zagrijanim scope cacheom i reparent test;
- parallel ancestor/descendant rename/reparent matrica;
- case-varijantni concurrent DN create;
- invalidator fault, RFC 4514 fixture, large-tree i no-op testovi.

### Faza 1 — authorization granica

- definisati OU manage/read-user permissions;
- source/destination subtree provjera za create/update/reparent/delete;
- actor-target i source/destination provjera user mappinga;
- auditirani SuperAdmin bypass;
- minimalni USER tree DTO.

### Faza 2 — distribuirani scope revision

- uvesti monotoni OU topology revision;
- emitovati durable change event u istoj transakcijskoj namjeri;
- cross-instance invalidacija/revision check;
- fail-closed postupanje za stale move/delete odluke.

### Faza 3 — concurrency i DB integritet

- serijalizovati hierarchy mutatione ili uvesti revision CAS;
- ponoviti graph/descendant/conflict provjere u transakciji;
- DB-enforced case-insensitive canonical DN identitet;
- race-safe delete snapshot i warning/audit semantika.

### Faza 4 — identity-provider ugovor

- RFC 4514 parser/serializer ili strogo dokumentovan subset;
- isti canonical DN ključ kroz manual, Entra/LDAPS materialization i update;
- migration collision report;
- length/escaping provjera nakon descendant rewritea.

### Faza 5 — invalidacija i operativnost

- obavezan principal invalidator sa outbox/retry/metricom;
- paging za users listu i lazy/minimal tree;
- hierarchy depth/node i mutation budget;
- batch/set-based descendant rewrite;
- no-op short circuit.

### Faza 6 — završna verifikacija

- svih 11 suiteova zeleno sa generated Prisma klijentom;
- ciljani E2E 10, 38, 41, 42 i 44 plus novi OU security scenariji;
- stvarni PostgreSQL serializable/concurrency testovi;
- multi-instance cache i directory-provider fixture matrica;
- rollback rehearsal i observability dashboard.

## 14. Rizik, rollback i acceptance

### Rizik implementacije

Scope enforcement može promijeniti instalacije koje scoped ADMIN trenutno koriste kao globalnog OU administratora. Topology revision i DN canonical key zahtijevaju migration inventar postojećih case collisiona i path/DN nekonzistentnosti. Set-based rewrite mora očuvati audit i unique ordering pri zamjeni ancestor patha.

### Rollback

- authorization enforcement uvoditi feature flagom uz security warning i obavezni bypass audit;
- revision/event mehanizam prvo dual-write, zatim enforce-read;
- DN canonical kolonu dodati nullable, backfillovati i tek nakon collision reporta uključiti unique;
- hierarchy CAS/lock može se vratiti na read-only maintenance režim, ne na neserijalizovani write;
- rollback cache promjene ne smije reaktivirati stari scope poslije movea.

### Globalni acceptance

1. Scoped ADMIN ne može čitati admin detalje niti mutirati OU/user izvan oba relevantna scopea.
2. Reparent/rename nema period u kojem druga instanca odobrava stari descendant scope.
3. Konkurentne topološke mutacije ne mogu proizvesti parent/path/DN nekonzistentnost.
4. Case-varijantni DN ima jedan DB identitet.
5. Mapping/delete revoke efekt je odmah vidljiv i pri cache faultu.
6. USER tree izlaže samo nužni DTO.
7. Manual i directory-sync DN ugovor je jedinstven i testiran.
8. Veliko stablo ima dokumentovane limite i predvidiv transakcijski trošak.

## 15. Traceability

| Nalaz                      | Kod/dokaz                                    | Test                                  | Faza |
| -------------------------- | -------------------------------------------- | ------------------------------------- | ---- |
| BA-organizational-units-01 | controller, mapping/update/delete helperi    | scoped ADMIN A/B E2E                  | 0–1  |
| BA-organizational-units-02 | scope catalog cache + `ouPath` evaluator     | two-instance stale move               | 0–2  |
| BA-organizational-units-03 | `organizational-unit-hierarchy-lock.ts`, snapshot guard | concurrent ancestor/descendant matrix | 0–3  |
| BA-organizational-units-04 | insensitive precheck + case-sensitive schema | concurrent case DN                    | 0–3  |
| BA-organizational-units-05 | optional invalidator/try-catch               | mapping/delete cache fault            | 0–5  |
| BA-organizational-units-06 | tree roles + full response mapper            | low-role response contract            | 0–1  |
| BA-organizational-units-07 | DN normalize/rewrite helpers                 | RFC 4514/provider fixtures            | 0–4  |
| BA-organizational-units-08 | `organizational-unit.limits.ts` + bounded reads + keyset user page + rewrite guard | bounds/rewrite specs + real-DB paging | 0–5  |
| BA-organizational-units-09 | early return on `changedFields.length === 0` | no-op PATCH + real-DB `updatedAt`     | 0–5  |

## 16. Otvorene pretpostavke

- Audit ne pretpostavlja da je ADMIN uvijek globalan; role assignment model eksplicitno podržava OU/service scope.
- Tree može biti potreban USER ulozi za ticket/request tokove, ali puni DN i interna metadata nisu dokazano nužni.
- PostgreSQL default collation/unique tretira DN string case-sensitive dok migration ne dokaže suprotno eksplicitnim indexom.
- Konačna RFC 4514 i directory source-of-truth odluka biće dodatno provjerena u modulu 35 — `directory-sync`.
- Korisnik je potvrdio prolaz kompletne CI/Playwright kolekcije, ali ona nema navedene negativne OU scope/multi-instance/concurrency scenarije.

## 17. Implementacijski closeout — W2.36 (`BA-organizational-units-06`)

**Nalaz.** `GET /organizational-units/tree` je dostupan svakoj roli (`USER`, `AGENT`, `ADMIN`,
`SUPER_ADMIN`) i vraćao je **puni** `OrganizationalUnitResponse` za cijelu organizaciju: `distinguishedName`,
`ouPath`, `company`, `department`, `parentId` i timestampove. Svaki autentifikovani račun dobijao je LDAP naming i
topologiju koja mu za selector nije potrebna.

**Korekcija.** Ruta ostaje dostupna svim rolama (filteri i „origin unit” dropdown je trebaju), ali odgovor ima
**dva oblika**, a odluka je na serveru:

| Pozivalac | Oblik | Sadržaj |
| --- | --- | --- |
| drži `organizationalUnit.manage` | admin projekcija (`OrganizationalUnitTreeNodeResponse`), i dalje **filtrirana** na sopstveni scope (W2.9) | sve kolone, uključujući DN i `ouPath` |
| bez te permisije (USER, AGENT, servisni račun) | minimalni selector oblik (`OrganizationalUnitTreeSummaryNode`) | `id`, `name`, `type`, `children` |
| bez identiteta (`actorUserId === null`) | minimalni oblik | kao gore — „nema konteksta” nikad nije širi odgovor |

Ograničenje nije serijalizacija nego **projekcija**: `getOrganizationalUnitSelectionTree` traži od Prisma-e tačno
`{ id, name, type, parentId }` (a `ouPath` koristi samo u `orderBy`, za redoslijed siblinga), pa osetljive kolone
**nisu pročitane**. Time kasnije dodato polje na model ne može iscuriti kroz ovu rutu.

**Politika grana (dogovorena ovdje, ne prećutana).** Pozivalac bez `organizationalUnit.manage` i dalje dobija
**cijelu topologiju** u minimalnom obliku, jer je filteri po OU-u i „origin unit” izbor dio poslovnog toka; ono što
se skriva je **opis** jedinice (DN, putanja, org metadata), ne postojanje grane. Filtriranje grana ostaje vezano za
scope permisije (W2.9) i nije dio ovog nalaza.

**Frontend.** `OrganizationalUnitTreeNode` sada ima opcione privilegovane kolone (`ouPath`, `distinguishedName`,
`company`, `department`, `parentId`): tree item prikazuje putanju samo kad postoji, detalji padaju na labelu tipa,
`flattenOriginUnitOptions` koristi `name` kad putanje nema, a `matchCatalogEntry` vraća `missing` bez putanje
umjesto da pogađa red po imenu.

**Dokaz.** `organizational-units.tree-shape.spec.ts` (**4**): pozivalac bez permisije izaziva `select` sa tačno
četiri kolone i odgovor koji, čak i kad fake klijent vrati **cijele redove**, nema nijedan zabranjeni ključ (ni
`DC=example`, ni `/Korisnici` u serijalizovanom odgovoru); nosilac permisije dobija admin projekciju (`select`
odsutan, `ouPath`/DN prisutni); `null` akter dobija minimalni oblik.
`get-organizational-unit-selection-tree.spec.ts` (**3**): ugovor `findMany` poziva, redoslijed siblinga, ključevi
ograničeni na `{id,name,type,children}`, i to da red sa nepostojećim roditeljem ne postaje lažni korijen.
Frontend: `ticket-display.spec.ts` +1 (labela bez putanje). Lokalno backend **16 suite / 83 testa** (`organizational-units/`),
frontend **65 fajlova / 265 testova** (organizational-units + directory + tickets + admin) i cijeli `tsc -b` zelen.

**Šta ovaj paket ne tvrdi.** Ne mijenja skup vidljivih grana za neprivilegovane pozivaoce (to je W2.9 scope
politika), ne dira `GET /organizational-units/:id` (već je `organizationalUnit.manage`) i ne uvodi reviziju ili
keš za tree — keširanje i operativne granice su `BA-organizational-units-08`.

## 18. Implementacijski closeout — W2.37 (`BA-organizational-units-07`)

**Nalaz.** DN ugovor nije bio provider-neutralan: parser je radio `split(',')`, rewrite je bio string
suffix, nije bilo escaped separatora, multi-valued RDN ni hex pravila, a descendant rewrite nije ponavljao
validaciju dužine. Provjera je pokazala i više od nalaza — backend je imao **dva** parsera: API normalizatori
(`organizational-units`, `directory-sync`, oba `split(',')`) i LDAPS parser
(`ldaps/distinguished-name.ts`, unescape regexom, `endsWith(',<base>')`, `(?<!\\),` regex), pa su manual i sync
tok mogli dati različit odgovor o istom imenu.

**Korekcija.** `common/ldap/rfc4514-distinguished-name.ts` je jedini čitač/pisač: RDN parser s escapes,
heksadecimalnim bajt-escape, quoted vrijednostima, `#hexstring`, multi-valued RDN i UTF-8; kanonski oblik za
pohranu; **jedan case-folded usporedni ključ** za manual i sync; RDN-aware `within-base`, `strict-descendant`
i `rewrite-ancestor`. Moduli zadržavaju svoje error kodove (`INVALID_DISTINGUISHED_NAME` / `INVALID_SCOPE`), a
`ldaps/distinguished-name.ts` je sada tanka projekcija na stari ugovor.

**Acceptance iz §14 (red 07).** Fixturei s escaped comma/plus/backslash, Unicode, case varijantama i
maksimalnim descendant rewriteom prolaze **deterministički**; prekoračenje limita poslije rewritea daje
dokumentovanu grešku (`INVALID_DISTINGUISHED_NAME`), a ne zapis izvan ugovora. Podržani subset je eksplicitno
dokumentovan: `/` u vrijednosti, prazna vrijednost, tip van `OU/DC/CN/O` i DN > 1024 znaka ostaju odbijeni;
`#hexstring` se ne dekodira (nema BER čitača) nego se čuva i poredi kao payload.

**Veza s otvorenim nalazima.** Novi usporedni ključ je **preduslov, ne zamjena** za `BA-organizational-units-04`
(DB-enforced case-insensitive identitet traži migraciju i collision report iz Faze 3/4), a operativne granice
rewritea ostaju `BA-organizational-units-08`. Detalji: [374](../implementation/374-w237-ba-organizational-units-07-rfc4514.md).

## 19. Implementacijski closeout — W2.37c (izmjena OU kroz stablo)

**Defekt.** Izmjena organizacione jedinice nije radila: ekran je prije otvaranja dijaloga tražio kataloški red i
lokalno odbijao s „Ova OU nije u manual-only katalogu“, a sam dijalog je PATCH-ovao **katalog**
(`…/manual-catalog/organizational-units/:externalId`). `PATCH /organizational-units/:id` je već postojao i
ispravno je prepisivao `ouPath`/DN podgrane, ali **nije znao za katalog**, pa je mirror ostajao na starom imenu i
putanji — isti razred kvara koji je W2.37b uklonio kod brisanja (stale mirror ⇒ `DUPLICATE_PATH` pri kasnijem
kreiranju, ili „nije u katalogu“ za jedinicu koju operater vidi u stablu).

**Korekcija.** Stablo je autoritet i za izmjenu: dijalog šalje `name`, `parentId` i `type`, a server **izvodi
DN** (`OU=<ime>,<DN parenta>`; korijenska jedinica uzima `DC=` namespace iz stabla i odbija s
`DIRECTORY_NAMESPACE_UNKNOWN` kad ga nema) i u **istoj transakciji** prepisuje mirror redove podgrane, ažurira
sopstveni kataloški red ili ga **usvaja** u katalog. Izmjena koja ne dira ime ni parent ne prepisuje DN
(promjena samo `type` ne pokreće rewrite). Kataloška forma za OU, `resolveCatalogEntry` i `handleSaved` su
uklonjeni, a greške izmjene su prevedene po kodu.

**Šta ovaj paket ne tvrdi.** Ne mijenja `BA-organizational-units-03` (stale-snapshot rewrite traži lock) ni
`-04` (DB case identitet traži migraciju); ne uvodi `company`/`department` u dijalog (DTO ih prima za API
pozivaoce). Detalji: [376](../implementation/376-w237c-manual-ou-edit-and-group-delete-audit.md).

## 20. Implementacijski closeout — W2.38 (mirror invariant i kapije)

**Šta je mjereno.** `W2.37c` je izmjenu OU preselio na stablo, ali je svaki od tri puta (create, update, delete)
provjeravao **svoju** kolonu u **svom** speku, pa nijedna tvrdnja nije glasila „katalog i stablo nisu razišli“.
Novi `backend/src/test-support/catalog-mirror-invariant.ts` (`findCatalogMirrorDrift` / `assertCatalogMirrorMatchesTree`)
tvrdi: isti `ouPath` za isti DN, bez duplih redova na DN-u ili putu, bez reda kataloga na putu jedinice sa drugim
DN-om (miješani namespace iz W2.36c), eksplicitne `links` (jedinica ↔ `externalId`) poslije preimenovanja, i
nijedan red na `deletedDistinguishedNames` poslije brisanja. Ručno unesen katalog red bez stabla ostaje legitiman.
Helper ima **7** vlastitih testova koji dokazuju da hvata sva tri istorijska kvara.

**Gdje se koristi.** `create-organizational-unit-from-tree.spec.ts` (dva uzastopna kreiranja + tvrdnja u
postojećem testu, **8** ukupno), `update-organizational-unit.mirror.spec.ts` (rename, reparent, adopt — **5**) i
`delete-organizational-unit.mirror.spec.ts` (novi test drži stanje u nizovima, pa poslije brisanja tvrdi da
nijedan katalog red nije ostao — **5**).

**Uz to.** `PATCH /organizational-units/:id` i `POST …/from-tree` su sada pokriveni i **uspjehom** u E2E
(`e2e/tests/63-groups-ou-lifecycle.spec.ts`). Dvije stvari su se pokazale tek u CI-ju: `GET /organizational-units/tree`
ne nosi `distinguishedName` (čita se sa detalja), a poslije brisanja OU detalj vraća **403**, ne 404 — pa se
„obrisano“ tvrdi stablom (`unitIsInTree`). Selekcija E2E više ne pada na smoke set za `organizational-units/` i
`directory-sync/`, a `63` se vozi i u fallbacku (`alwaysRunSpecs`). Detalji: [377](../implementation/377-w238-gate-integrity.md).

**Dokaz u CI-ju.** CI [`46213002015`](https://github.com/mudzy992/help-desk-enterprise/actions/runs/46213002015) **success** — 9 poslova zelenih, E2E **28/28** (27 smoke/RBAC + `63-groups-ou-lifecycle`). Prva tri prolaza su pala na pretpostavkama samog speka (stablo ne nosi `distinguishedName`; poslije brisanja OU detalj vraća 403), što je kapiju i dokazalo — vidi tabelu u [377](../implementation/377-w238-gate-integrity.md#4a-kapija-je-uhvatila-sama-sebe-tri-ci-prolaza).

## 21. Implementacijski closeout — W2.63 (granice čitanja i rewritea)

**Defekt.** Stablo se čitalo bez `take`, detalj i lista korisnika vraćali su sve mapirane korisnike, a rename/reparent je
radio jedan `UPDATE` po potomku unutar tree-wide advisory locka. Trošak je bio funkcija veličine tenanta, ne zahtjeva.

**Ispravka.** Granice su na jednom mjestu (`organizational-unit.limits.ts`): stablo 2000 čvorova (upit traži `limit + 1`,
preko toga `TREE_TOO_LARGE` 409), lista korisnika je keyset stranica (`take` 1–100, `total`, `nextCursor`, kursor vezan
za jedinicu), detalj nosi 50 korisnika + `userCount`, a podstablo iznad 1000 potomaka se odbija kao `SUBTREE_TOO_LARGE`
(409) prije locka i prije transakcije.

**Dokaz.** `organizational-unit-bounds.spec.ts` 11, `organizational-unit-rewrite-budget.spec.ts` 2, real-Postgres
`organizational-unit-user-paging.integration.spec.ts` 2, `jest organizational-units|authorization` 346, frontend
`organizational-units-api.spec.ts` 5 + `load-directory.spec.ts` 4.

**Granica.** Rewrite nije preveden na jedan set-based SQL statement (traži `updatedAt` ugovor iz W2.59 i in-memory double
koji ne izvršava `$executeRaw`); zato je granica operativna. Directory ekran i dalje radi zahtjev po jedinici, sada
stranicu po jedinici uz klijentski budžet i `partialFailure` kad budžet ponestane. Detalji:
[405](../implementation/405-w263-ba-organizational-units-08-operative-bounds.md).

## 22. Implementacijski closeout — W2.64 (identičan PATCH ne piše ništa)

**Defekt.** `updateOrganizationalUnit` je računao `changedFields`, ali ništa nije zavisilo od njega: identičan PATCH je
otvarao transakciju, uzimao tree-wide lock, pisao `UPDATE`, pisao `organizationalUnit.updated` sa praznim
`before`/`after` i bumpovao katalošku reviziju — pa su sve ostale instance odbacile scope snapshot bez razloga.

**Ispravka.** Odluka je premještena prije provjera dostupnosti identiteta, čitanja potomaka i transakcije; prazan
`changedFields` vraća trenutni detalj i ne dira ništa. Poređenje ide na pohranjene (normalizovane) vrijednosti, pa je
`"  Root  "` no-op, a `company`/`type`/`parentId` su promjene. Validacija i `NOT_FOUND` ostaju ispred odluke.

**Dokaz.** `update-organizational-unit.noop.spec.ts` 5, real-Postgres `organizational-unit-update-noop.integration.spec.ts`
2 (baza: `updatedAt` stoji, nula audit redova, revizija nepromijenjena), `jest organizational-units` 150,
`jest organizational-units|authorization|directory-sync` 480.

**Granica.** Nema realtime markera — OU kontroler nije u `@AdminConfigDomains`, pa OU nikad nije ni objavljivao
`admin.config.updated`. Detalji: [406](../implementation/406-w264-ba-organizational-units-09-noop-patch.md).
