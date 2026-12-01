# W2.59 — `BA-organizational-units-03`: rewrite hijerarhije se serijalizuje, zastario snapshot se odbija

**Datum:** 2026-12-01
**Nalaz:** [`BA-organizational-units-03`](../audits/05-organizational-units.md#ba-organizational-units-03--stale-snapshot-hierarchy-rewrite) (P2, `organizational-units`)
**Veze:** [`W2.58`/399](399-w258-ba-organizational-units-04-dn-case-identity.md) (isti modul — donosi stabilan ključ, ne redoslijed), [`W2.37c`/376](376-w237c-manual-ou-edit-and-group-delete-audit.md) (izmjena OJ sa mirrorom kataloga), [`W2.11`/342](342-w211-ou-catalog-revision.md) (revizija kataloga za cross-instance scope)

## 1. Nalaz i šta je izmjereno u kodu

Audit: *current, parent graph, potomci i konflikti čitaju se prije `$transaction`; transakcija ne zaključava hijerarhiju niti potvrđuje `updatedAt`/revision. Potomci se zatim slijepo updateuju iz ranijeg snapshot-a.*

Izmjereno u `update-organizational-unit.ts` prije ove ispravke:

| Korak | Kada se izvršavao | Zašto nije dovoljno |
| --- | --- | --- |
| `loadOrganizationalUnit` (current) | prije `$transaction` | drugi tok ga može preimenovati/premjestiti prije nego što prvi uopšte uđe u transakciju |
| `assertParentChangeIsValid` (cycle) | prije `$transaction` | provjera ciklusa vrijedi za graf koji je u međuvremenu mogao nestati |
| `loadParentOrganizationalUnit` (novi parent) | prije `$transaction` | novi DN se izvodi iz `parent.distinguishedName`; ako se parent pomjerio, DN je već zastario |
| `descendants = findMany(ouPath startsWith …)` | prije `$transaction` | lista se kasnije **slijepo** prepisuje: dijete dodano u međuvremenu ostaje na staroj putanji, a dijete obrisano izaziva upis u red kojeg nema |
| `assertRewrittenPathsAreAvailable` / `…DistinguishedNames…` | prije `$transaction` | dvije paralelne izmjene obje vide „slobodno" |
| `$transaction` | — | bez `lock`, bez provjere `updatedAt`/revizije: samo niz `update` poziva |

Posljedica iz audita (izgubljena izmjena, parent/path/DN nekonzistentnost) je posljedica **redoslijeda**, a ne identiteta: `W2.58` je uveo `lower("distinguishedName")` unique indeks, ali indeks odbija duplikat — ne može narediti dva pisca.

## 2. Korekcija

### 2.1 Jedan lock za cijelo stablo, u transakciji

`organizational-unit-hierarchy-lock.ts`:

```ts
await transaction.$executeRaw`SELECT pg_advisory_xact_lock(${namespace}, ${resource})`;
// namespace = 1_397_051_459, resource = 1
```

`pg_advisory_xact_lock` se **ne** otpušta ručno: pušta se na COMMIT/ROLLBACK, pa pisac koji padne ne može zaglaviti stablo (to je razlog zašto nije `pg_advisory_lock`, sesijski). Lock se **ne** preskače na timeout — drugi pisac čeka, pa odlučuje nad commitovanim stanjem.

| Pisac | Datoteka | Šta lock pokriva |
| --- | --- | --- |
| create (`POST /organizational-units`) | `create-organizational-unit.ts` | parent se **ponovo čita** pod lockom, `ouPath` se ponovo izvodi; DN ulaz se ponovo validira prema commitovanom parentu |
| update / rename / reparent | `update-organizational-unit.ts` | snapshot provjera, ponovna provjera identiteta i dostupnosti, rewrite podgrane |
| delete | `delete-organizational-unit.ts` | brojanje blokera i kaskada ne mogu se ukrstiti sa rewriteom podgrane |
| create sa directory ekrana | `directory-sync/create-organizational-unit-from-tree.ts` | parent i identitet se čitaju pod lockom |
| LDAPS apply (po redu plana) | `directory-sync/ldaps/apply-directory-sync-plan.ts` | svaki upis OJ-a dobija vlastitu transakciju + lock; plan ostaje red-po-red, pa jedan neuspjeh i dalje ne ruši ostatak |

**Zašto jedan ključ, a ne lock po podgrani.** Reparent prepisuje podgranu proizvoljne veličine, a njegova valjanost zavisi od predaka i od redova **izvan** premještene podgrane (cycle provjera, dostupnost putanje). Birati „tačne" redove po zahtjevu je isto rezonovanje koje je ovdje već jednom omanulo. Upisi su rijetke administratorske operacije, ne korisnički saobraćaj.

**Zašto ne `DatabaseLockService`.** Njegov `withAdvisoryLock` izvršava *callback* pod lockom i postavlja `lock_timeout` (5 s), pa bi čekanje isteklo kao `DATABASE_LOCK_TIMEOUT` — interna greška, ne domenski odgovor. Ovim piscima treba „sačekaj pa odluči", što `pg_advisory_xact_lock` u transakciji daje bez dodatnog sloja. Isti obrazac već koristi `users/super-admin-invariant.ts`.

**Redoslijed lockova.** `delete` prvo uzima last-SuperAdmin lock, pa hijerarhijski (`organizational-unit-hierarchy-lock.ts` i `super-admin-invariant.ts` to zapisuju). Nijedan put ih ne uzima obrnuto, pa par ne može u deadlock.

### 2.2 Snapshot: izmjena se odbija, ne prepisuje

`assert-organizational-unit-hierarchy-snapshot.ts` pamti stanje iz kojeg je izmjena izračunata i, **pod lockom**, traži da to još bude commitovano stanje. Ako nije → `STALE_HIERARCHY_SNAPSHOT` (409).

U snapshot ulaze tri stvari, jer svaka može učiniti izračunati DN/putanju nevažećom bez dodirivanja samog reda:

- **red OJ-a** (`updatedAt`) — rename/reparent **bilo kojeg pretka** prepisuje taj red, pa se zastario `ouPath` hvata ovdje;
- **parent** (`updatedAt`) — novi DN je `OU=<ime>,<DN parenta>`, pa bi pomjereni parent bio „zapečen" u upis;
- **svi potomci** (`id` + `updatedAt`, kao skup) — slijepi rewrite bi promašio dijete dodano u međuvremenu, odnosno pregazio promjenu postojećeg.

Zašto `updatedAt`, a ne nova kolona `version`: `updatedAt` se pomjera na svakom upisu, na svakom putu, bez migracije i bez mjesta koje neko može zaboraviti da bumpuje. Dva upisa u istoj milisekundi se ne razlikuju — zato je redoslijed ipak lock, a snapshot samo prevodi *zastarjelu odluku* u vidljiv konflikt.

### 2.3 Dostupnost se odlučuje još jednom, pod lockom

Nakon locka `update` ponovo izvršava `assertOrganizationalUnitIdentityIsAvailable`, `assertRewrittenPathsAreAvailable` i `assertRewrittenDistinguishedNamesAreAvailable`. Snapshot dokazuje da se **ova** grana nije pomjerila, ali sestrinska podgrana je mogla zauzeti putanju dok je zahtjev čekao — to hvata samo ponovna provjera nad commitovanim redovima.

### 2.4 Ekran

`organizational-unit-tree-edit-form.tsx` mapira `STALE_HIERARCHY_SNAPSHOT` na `directory.ouUpdateStale`: *„Neko drugi je u međuvremenu promijenio ovu granu stabla. Osvježite prikaz i pokušajte ponovo."* Backendova engleska rečenica ne stiže na ekran (isti ugovor kao W2.37c/b).

## 3. Dokaz

| Provjera | Rezultat |
| --- | --- |
| `organizational-unit-hierarchy-serialization.spec.ts` (nov) | **9 testova** — 409 mapiranje; lock prije prvog upisa; odbijanje kad se red OJ-a, potomak ili parent pomjerio; ponovna dostupnost pod lockom; uspješan rewrite; create ponovo izvodi putanju; create odbija pomjereni parent |
| `organizational-unit-hierarchy-concurrency.integration.spec.ts` (nov, real Postgres) | **2 testa** — drugi sesija drži lock, izmjena čeka pa se odbija kao `STALE_HIERARCHY_SNAPSHOT` uz sačuvanu tuđu izmjenu; tri paralelna pisca (rename pretka, reparent i rename potomka) daju bar jedan uspjeh, **nijednu grešku koja nije `STALE_HIERARCHY_SNAPSHOT`**, i podgranu koja je i dalje konzistentna (putanja/DN tačno ono što commitovani parent implicira) |
| `apply-directory-sync-plan.spec.ts` | **7** (nov test: lock prije `create` i prije `update`, ispravan ključ) |
| `organizational-unit-tree-edit-form.spec.tsx` | **7** (nov test: 409 → `directory.ouUpdateStale`) |
| `delete-organizational-unit.spec.ts` / `….last-super-admin.spec.ts` | ažurirano na dva locka u dokumentovanom redoslijedu (`1_397_051_457`, `1_397_051_459`) |
| `jest src/modules/organizational-units src/modules/directory-sync src/modules/install src/modules/policy-packs src/modules/users src/modules/audit-log` | **661 test** prolazi (integracioni specovi se lokalno preskaču bez baze) |
| `npm run build`, `eslint` nad modulima, `node --test scripts/*.test.mjs` | ✓ |
| `npx tsc --noEmit` | samo dvije postojeće `TS2835` greške (announcement-delivery, user-delete-audit), nisu iz ovog paketa |

Integracioni spec je dodat u `backend/scripts/run-isolated-integration.mjs`, pa ga CI izvršava u svom prolazu; lokalno nema baze, pa je **njegov dokaz CI**, ne moja tvrdnja.

## 4. Granica

- **Lokalno nije izvršen** nijedan integracioni test (nema Postgres/`PRIVACY_IT_DATABASE_URL`). Ono što je lokalno izmjereno su unit testovi i build; ponašanje locka na stvarnim sesijama dokazuje CI.
- **Nema migracije.** Lock je PostgreSQL funkcija, snapshot koristi postojeći `updatedAt` — paket ne dira šemu.
- **Lock serijalizuje pisce, ne odlučuje ko je u pravu.** LDAPS apply i dalje piše **apsolutne** vrijednosti iz plana izračunatog iz direktorija; ako se ručna izmjena i apply ukrste, redovi ostaju konzistentni (to lock garantuje), ali *koja* vrijednost ostaje je pitanje prioriteta plan-vs-stablo i ostaje otvoreno, imenovano ovdje a ne zaglađeno.
- **`STALE_HIERARCHY_SNAPSHOT` je i namjerno grub:** izmjena `type` na parentu takođe obara snapshot djeteta, iako DN ostaje tačan. Cijena je jedan ponovni pokušaj sa svježim prikazom; alternativa je da se u snapshot uvuče precizniji ključ, što bi opet bilo mjesto koje neko može zaboraviti da bumpuje.
- **Klijent i dalje šalje `name`/`parentId`, ne verziju.** Optimistička provjera je serverska: ono što je pročitano prije locka mora biti commitovano pod lockom. Eksplicitan `If-Match`/version u API-ju nije dio ovog paketa.

## 5. Reference

- Kod: `backend/src/modules/organizational-units/organizational-unit-hierarchy-lock.ts`, `assert-organizational-unit-hierarchy-snapshot.ts`, `update-organizational-unit.ts`, `create-organizational-unit.ts`, `delete-organizational-unit.ts`, `backend/src/modules/directory-sync/create-organizational-unit-from-tree.ts`, `backend/src/modules/directory-sync/ldaps/apply-directory-sync-plan.ts`
- Greška i mapiranje: `organizational-unit.error.ts` (`STALE_HIERARCHY_SNAPSHOT`), `map-organizational-unit-error.ts` (409)
- Testovi: `organizational-unit-hierarchy-serialization.spec.ts`, `organizational-unit-hierarchy-concurrency.integration.spec.ts`, `apply-directory-sync-plan.spec.ts`, `organizational-unit-tree-edit-form.spec.tsx`
- Ekran: `frontend/src/i18n/locales/{bs,en}/common.json` — `directory.ouUpdateStale`
- Plan: [`EXECUTION-PLAN-REMAINING.md` — napomena uz `W2.59`](../EXECUTION-PLAN-REMAINING.md)
