# W2.61 — `BA-groups-09`: lista grupa je stranica, a scope je SQL filter

**Datum:** 2026-12-02
**Nalaz:** [`BA-groups-09`](../audits/06-groups.md#ba-groups-09--neograničeni-read-i-post-filter) (P3, `groups`)
**Veze:** [`W2.10` — users list scope](340-w29-ou-control-plane-scope.md) (isti obrazac za kolekciju bez id-a u URL-u), [`W2.44`/routing lista](../audits/13-routing.md) (keyset + scope pushdown koji je ovdje preuzet), `BA-groups-10` (`W2.62`, sljedeći — no-op PATCH)

## 1. Nalaz i šta je izmjereno u kodu

Audit: *list učitava sve grupe pa filtrira u memoriji; detail učitava sve članove sa e-mailom; `/mine` za SuperAdmin učitava sve grupe. Nema `take/skip`, member page ni hard limit.*

Izmjereno prije paketa:

| Put | Šta je radio | Posljedica |
| --- | --- | --- |
| `GET /groups` | `group.findMany` bez `take`; `_count.members` + `members { take: 0 }`; `listAccessible` je **poslije** čitanja filtrirao red po red kroz `decideAuthorizationAccess` | cijela tabela u procesu, uključujući redove koje akter ne smije vidjeti; `total` ne postoji, pa ni stabilna stranica |
| `GET /groups/:id` | `members` bez `take`, sa `user.email` | grupa sa 10 000 članova = 10 000 redova u jednom odgovoru za drawer koji prikaže dvadeset |
| `GET /groups/mine` | bez filtera za SuperAdmin, bez `take` | endpoint imenovan „moje" vraća sve, i to bez granice; pozivalac ne može znati da je proširen |

Zato je nalaz bio P3 — nije probijao autorizaciju po sebi (filter je ipak primijenjen), ali je pravio neograničen trošak i činio `total`/stranice nemogućim.

## 2. Korekcija

### 2.1 Scope je `WHERE`, a ne `filter()`

`resolve-group-list-scope.ts` prevodi context u **ids organizacionih jedinica**:

- prvo „probe" jedinica sa putanjom koju nijedan path scope ne može pokriti — ako `decideAuthorizationAccess` dozvoli, akter ima unscoped grant ili je lokalni SuperAdmin i tabela je otvorena;
- inače se čita **samo** `(id, ouPath)` kataloga jedinica i svaka jedinica se propušta kroz **istu** funkciju odlučivanja koju koristi guard.

Time pravilo nije reinplementirano u SQL-u (što bi bilo mjesto gdje se scope može razići i postati eskalacija), nego je SQL predikat tačna projekcija stvarne odluke. Prazna lista jedinica ostaje prazna stranica — nikad „sve".

`list-groups.ts` zatim gradi `organizationalUnitId: { in: [...] }`; traženi `organizationalUnitId` i scope dijele istu kolonu, pa prazna presjek ostaje prazna (`in: []`, nikad tiho zamijenjen filter).

### 2.2 Stranica, ne tabela

- `GET /groups` vraća `{ items, total, take, cursor, nextCursor, hasMore }`; `take` default **50**, DTO i servis kapiraju na **100**.
- Redoslijed je `(ouPath, name, id)` — `id` je tie-breaker, pa dvije istoimene grupe u istoj jedinici ne mogu zamijeniti mjesta između dvije stranice.
- Stranica se adresira **keyset** cursorom (`base64url` JSON) sa `filterKey` koji vezuje cursor za filtere **i** za scope aktera; cursor iz drugog scopea je `400`, ne replay.
- `total` je `count` **istog** filtera (scope + tražena jedinica), pa se stranica i broj ne mogu razići.

### 2.3 Članovi su vlastita stranica

- `GET /groups/:id` nosi **preview** od 50 članova (`groupMemberPreviewTake`), a `memberCount` ostaje pravi broj.
- `GET /groups/:id/members?take&cursor` je paginirani read (`(createdAt, id)` keyset, cursor vezan za grupu, `total` = broj članova grupe).

### 2.4 `/mine` kaže šta radi

- `scope=membership` (**default**) — grupe čiji je akter član;
- `scope=all` — SuperAdmin proširenje, sada **traženo**; za sve ostale (i za SuperAdmin identitet koji nije `isLocalOnly`) `403`;
- odgovor je stranica sa `scope` poljem, pa klijent zna šta je dobio.

Posljedica za UI koju treba znati: ticket inbox više ne pravi tab po grupi za SuperAdmina — tabovi su grupe u kojima je stvarno član.

## 3. Dokaz

| Provjera | Rezultat |
| --- | --- |
| `groups.service.list-accessible.spec.ts` (prepisan) | **8** — scope u `WHERE` za OU-scoped grant (dvije jedinice pod `/A`), unscoped grant bez filtera **i bez skena kataloga**, service-scoped grant → `in: []` i prazna stranica, tražena jedinica izvan scopea → prazno, unutar scopea → ostaje, lokalni SuperAdmin bez skena, nelokalni SuperAdmin → ništa, cursor iz drugog scopea → `400`; double poštuje filter, pa `items`/`total` nisu samo „oblik upita" |
| `list-groups-page.spec.ts` (nov) | **10** — stranica + jedan probe red (`take + 1`), hod kroz sve stranice bez ponavljanja u DB redoslijedu, kapiranje `take`, neispravan cursor, `filterKey` vezan za filter/scope, stabilan sort scope id-eva; member stranica: redoslijed, `take + 1`, nastavak tačno poslije zadnjeg, `NOT_FOUND` za nepostojeću grupu, cursor vezan za grupu |
| `list-my-groups.spec.ts` (prepisan) | **9** — membership default, stranica sa `total`, `scope=all` odbijen za ne-SuperAdmina, dozvoljen za lokalnog SuperAdmina, default **ne** proširuje ni za SuperAdmina, nelokalni SuperAdmin odbijen, `effectiveAutoAssign` semantika netaknuta |
| `group-list-pagination.integration.spec.ts` (nov, real Postgres) | **6** — 64 grupe / 2 jedinice / kolizione imena: hod kroz sve stranice bez ponavljanja uz stabilan `total`, redoslijed `(path, name, id)` tačno kako baza vraća preko join-a, scope koji nikad ne pročita tuđi red, filter jedinice sa svojim `total`, detail preview 50 uz `memberCount` 55, member stranica 55 bez ponavljanja |
| `groups.service.spec.ts` | duplikat testa kolekcije uklonjen — isti slučaj je sada u posvećenom specu i **jači** (double poštuje filter). Ostalih 154 testa modula prolazi |
| `jest groups\|routing\|authorization` | **415** prolazi (24 preskočeno) |
| frontend: `groups-api.spec.ts` (nov) | **7** — agregacija do `hasMore=false`, eksplicitna `GROUP_LIST_LIMIT_EXCEEDED` na plafonu, `INVALID_GROUP_LIST_PAGINATION` za cursor koji ne napreduje ili se ponavlja, filter jedinice se nosi kroz stranice |
| frontend: `vitest run src` | **1959** prolazi (485 fajlova), `eslint --max-warnings=0` i `vite build` zeleni |
| `nest build`, `tsc --noEmit`, `node --test scripts/*.test.mjs` | zeleno (osim dvije postojeće `TS2835` greške koje nisu iz ovog paketa) |

Integracioni spec se lokalno preskače (nema baze) — njegov dokaz je CI.

## 4. Granica

- **`GET /routing/groups` nije diran** — to je zaseban, već ograničen read koji vraća samo grupe koje viewer smije koristiti za rutiranje.
- **Pickeri** (SLA eskalacija, KB forma, unrouted queue, reports filteri) i dalje traže „sve" kroz `listGroups()`, ali sada kroz **agregaciju stranica sa plafonom** (10 × 50) i eksplicitnu grešku iznad njega — isti obrazac kao `collectServicePages`. To je svjesno: ti ekrani biraju jednu grupu iz liste i nemaju svoj pager; tiho skraćivanje bi bilo gore od jasnog prestanka.
- **Admin ekran** koristi `listGroupPage` i „load more" uz „prikazano X od Y" — ne agregira.
- **`BA-groups-10`** (no-op PATCH i `updatedAt` bez promjene) nije dotaknut i ostaje sljedeći paket (`W2.62`).
- Nema migracije: keyset koristi postojeće kolone, a scope postoji kao `organizationalUnitId`.
- Nema novog ekrana: promjena je u tome **koliko** ekran čita i kako to saopštava („prikazano X od Y" + „load more"), ne u novom toku.

## 5. Reference

- Kod: `backend/src/modules/groups/list-groups.ts`, `list-group-members.ts`, `list-my-groups.ts`, `resolve-group-list-scope.ts`, `groups-list-cursor.ts`, `load-group-record.ts`, `groups.service.ts`, `groups.controller.ts`, `groups-mine.controller.ts`, `dto/list-groups-query.dto.ts`, `dto/list-group-members-query.dto.ts`, `dto/list-my-groups-query.dto.ts`, `groups.constants.ts`
- Frontend: `frontend/src/services/groups-api.ts`, `frontend/src/pages/groups-page.tsx`, `frontend/src/components/groups/groups-panel.tsx`, `frontend/src/components/groups/group-members-section.tsx`, `frontend/src/lib/tickets/use-my-groups.ts`
- Testovi: `groups.service.list-accessible.spec.ts`, `list-groups-page.spec.ts`, `list-my-groups.spec.ts`, `group-list-pagination.integration.spec.ts`, `frontend/src/services/groups-api.spec.ts`
- E2E: devet čitanja `GET /groups` u `e2e/tests` sada čita `{ items }` (10, 12, 15, 16, 26, 38, 41, 63)
