# W2.63 — `BA-organizational-units-08`: operativne granice čitanja i rewritea

**Datum:** 2026-12-03
**Nalaz:** [`BA-organizational-units-08`](../audits/05-organizational-units.md#ba-organizational-units-08--neograničeni-readrewrite-trošak) (P3, `organizational-units`)
**Veze:** [`W2.59`](401-w259-ba-organizational-units-03-hierarchy-serialization.md) (`BA-organizational-units-03`, isti write put), [`W2.61`](403-w261-ba-groups-09-group-list-pagination.md) (`BA-groups-09`, isti keyset obrazac u susjednom modulu), [`W2.60`](402-w260-ba-organizational-units-05-principal-invalidation.md) (`BA-organizational-units-05`)

## 1. Nalaz

Audit: *tree učitava cijelu tabelu i rekurzivno je sastavlja; detail i list-users vraćaju sve direktne korisnike; update učitava sve potomke i izvršava jedan `UPDATE` po potomku. Nema depth/node/user limita ni paginacije.*

Četiri putanje, svaka sa svojim troškom:

| Putanja | Trošak prije | Zašto je to problem |
| --- | --- | --- |
| `GET /organizational-units/tree` | `findMany` bez `take` + rekurzivna assembly | memorija i vrijeme rastu sa cijelim tenantom, a ne sa odgovorom |
| `GET /organizational-units/:id` | svi mapirani korisnici u odgovoru | veličina detalja raste sa veličinom jedinice |
| `GET /organizational-units/:id/users` | svi mapirani korisnici, jedan odgovor | isto, bez ikakve stranice |
| `PATCH /organizational-units/:id` | jedan `UPDATE` po potomku unutar tree-wide locka | lock drži sve ostale pisce hijerarhije dok traje rewrite nepoznate dužine |

Acceptance traži **izmjerene granice** i **kontrolisan pad iznad limita** — ne „radi brže".

## 2. Korekcija

### 2.1 Granice su na jednom mjestu

`organizational-unit.limits.ts`:

| Granica | Vrijednost | Šta ograničava |
| --- | --- | --- |
| `maximumTreeNodes` | 2000 | jedan read stabla (upit traži `limit + 1`) |
| `maximumSubtreeRewriteNodes` | 1000 | jedan rename/reparent rewrite |
| `userListDefaultTake` / `userListMaximumTake` | 50 / 100 | stranica korisnika jedinice |
| `detailUserPreview` | 50 | preview korisnika u detalju |

### 2.2 Stablo se čita do granice, ne do kraja tabele

Oba čitača (`getOrganizationalUnitTree`, `getOrganizationalUnitSelectionTree`) traže `maximumTreeNodes + 1` redova. Prvi red preko granice je dovoljan da se zahtjev odbije kao `TREE_TOO_LARGE` (409) — tabela se nikad ne materijalizuje u cjelini, a odbijanje košta jedan red. Poruka imenuje granicu, pa operator zna šta je prekoračeno.

### 2.3 Korisnici jedinice su stranica

`GET /organizational-units/:id/users?take&cursor` vraća `{ items, total, hasMore, nextCursor }`:

- `take` je u DTO-u ograničen (`1..100`) i još jednom clampan u servisu, pa ni interni poziv ne može tražiti više od stranice;
- redoslijed je `displayName`, `id`, a kursor je **keyset** (vrijednost posljednjeg reda, ne offset), pa ubacivanje korisnika između dvije stranice ne može nekog korisnika prikazati dvaput ili preskočiti;
- `total` je stvarni broj korisnika jedinice (kursor pomjera prozor, ne sužava count);
- kursor nosi `filterKey` vezan za jedinicu, pa kursor iz jedinice A na jedinici B vraća `400 INVALID_ORGANIZATIONAL_UNIT_USER_CURSOR` — inače bi kursor bio način da se zaobiđe OU guard koji se odlučuje po jedinici.

### 2.4 Detalj nosi preview i tačan broj

`GET /organizational-units/:id` vraća najviše `detailUserPreview` (50) korisnika i `userCount`. Isti obrazac koji `GET /groups/:id` koristi za članove (W2.61): veličina odgovora prestaje da zavisi od veličine jedinice.

### 2.5 Rewrite potomaka se odbija prije locka

`updateOrganizationalUnit` je i poslije W2.59 linearan u podstablu (jedan `UPDATE` po potomku) i radi ga **unutar** tree-wide advisory locka. Zato se `assertSubtreeRewriteWithinBounds` izvršava odmah poslije čitanja potomaka, a **prije** preostalih availability provjera i prije `$transaction`: podstablo iznad `maximumSubtreeRewriteNodes` vraća `SUBTREE_TOO_LARGE` (409) bez locka, bez writea i bez audita. Redoslijed je i testiran — lock se ne smije uzeti za rewrite koji modul odbija.

**Šta nije urađeno i zašto:** rewrite nije preveden na jedan set-based SQL statement. Prelazak na `UPDATE … FROM` bi zaobišao `@updatedAt` i `updatedAt` snapshot iz W2.59, a in-memory Prisma double (`create-in-memory-organizational-unit-prisma.ts`) izvršava `$executeRaw` kao no-op — pa bi dvije postojeće grupe specova (`organizational-unit-hierarchy.spec.ts`, `.mirror.spec.ts`) tvrdile rewrite koji se u testu ne bi desio. Granica je zato operativna: rewrite iznad 1000 potomaka je odbijen, a rewrite do 1000 potomaka ostaje linearan i mjeren. Ako se pokaže potreba za većim podstablima, set-based put je sljedeći korak i traži i double i `updatedAt` ugovor.

## 3. Dokaz

| Provjera | Rezultat |
| --- | --- |
| `organizational-unit-bounds.spec.ts` (nov) | **11** — upit traži `limit + 1`; stablo na granici se sastavlja; jedan red preko granice je `TREE_TOO_LARGE` → 409; selection tree isto; guard prihvaća 1000 i odbija 1001; stranica korisnika vraća `total` + kursor; hod kroz kursor vraća svaki korisnik tačno jednom; `take` iznad maksimuma je clampan; kursor druge jedinice je 400; detalj nosi 50 preview + `userCount` |
| `organizational-unit-rewrite-budget.spec.ts` (nov) | **2** — podstablo na granici se rewritea; 1001 potomak je `SUBTREE_TOO_LARGE` **prije** locka i bez ijednog `update` poziva |
| `organizational-unit-user-paging.integration.spec.ts` (nov,real Postgres) | **2** — 25 korisnika sa duplim `displayName` se hodom kroz kursor vrati svaki tačno jednom, u 3 stranice; korisnik druge jedinice sa istim imenom se nikad ne vrati |
| `groups`/`organizational-units`/`authorization` | `jest src/modules/organizational-units src/modules/authorization` **346** prolazi (12 preskočeno) |
| frontend | `organizational-units-api.spec.ts` (nov) **5**, `load-directory.spec.ts` **4**; `tsc`, `eslint`, `prettier` zeleno |
| `wiring:check` | 638 ruta (nema nove rute — `take`/`cursor` su query parametri postojeće rute) |

## 4. Granica

- **Directory ekran i dalje radi jedan zahtjev po jedinici** (`loadDirectory`). Svaki od tih zahtjeva je sada stranica, a klijent hoda najviše `organizationalUnitUserPageBudget` (20) stranica po jedinici i takav hod prijavljuje kao `partialFailure`, pa ekran više ne tvrdi da prikazuje cijeli direktorij. Fan-out po broju jedinica ostaje; njegovo rješenje je jedan paginirani `GET /users` sa OU filterom, što je izvan ovog nalaza.
- **Wire promjena je stvarna** za `GET /:id/users` (array → stranica) i aditivna za `GET /:id` (`userCount`). Frontend čita oba oblika array/stranica, pa stack koji još servira `master` build ne pada; E2E kolekcija ovu rutu ne dira.
- **`BA-organizational-units-09`** (no-op PATCH piše update i audit) ostaje otvoren i sljedeći je paket. Ovaj paket ga ne dodiruje: granica je 1000 potomaka, ali identičan PATCH i dalje piše.
