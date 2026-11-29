# W2.41 — `BA-groups-06`: izgubljena trka je 409, ne 500

- **Datum:** 2026-12-01
- **Grana:** `arena/864951a6-help-desk-enterprise`
- **Vrsta paketa:** BA nalaz (P2) — `BA-groups-06`
- **Pogođeni moduli:** `groups` (create, membership add/remove, delete/update mapa grešaka)
- **Migracije:** nema
- **Promjena javnog API ugovora:** nema novih kodova; postojeći `DUPLICATE_KEY`, `MEMBER_ALREADY_EXISTS`, `FALLBACK_CONFLICT`, `MEMBER_NOT_FOUND`, `NOT_FOUND` sada stižu i kad trku izgubi baza

## 1. Nalaz

Tri mjesta u modulu rade **read-before-write**:

| Put | Čitanje | Upis | Indeks koji sudi |
| --- | --- | --- | --- |
| `POST /groups` | `generateGroupKey` traži slobodan slug | `group.create` | `Group_key_key` |
| `POST /groups/:id/members/:userId` | `groupMember.findUnique` | `groupMember.create` | `GroupMember_groupId_userId_key` |
| `DELETE` članstva, `PATCH`/`DELETE` grupe | `loadGroupRecord` / `findUnique` | `update`/`delete` | P2025 (red je nestao) |

U trci drugi zahtjev gubi unique indeks, ali `mapGroupsError` je propuštao **nepoznate Prisma greške** — pa je
klijent dobijao 500. To nije samo ružna poruka: klijent ne zna da li je grupa nastala, da li treba novi key, ni da
li ponoviti dodavanje člana. Acceptance nalaza traži „determinističke 2xx/409 rezultate bez 500 i bez duplog
audita“.

## 2. Korekcija

### 2.1 Mapira se konkretan indeks, ne „svaki P2002“

Novi `backend/src/modules/groups/prisma-group-error.ts` prepoznaje grešku po **imenu indeksa**, po `target`
poljima i po poruci (adapter ih prijavljuje na sva tri načina; `23505` je native Postgres kod):

| Uslov | Domenski kod | HTTP |
| --- | --- | --- |
| `GroupMember_groupId_userId_key` (ili `target: ['groupId','userId']`) | `MEMBER_ALREADY_EXISTS` | 409 |
| `Group_fallback_per_organizational_unit_key` | `FALLBACK_CONFLICT` | 409 |
| `Group_key_key` (ili `target: ['key']`) | `DUPLICATE_KEY` | 409 |
| `P2025` + `meta.modelName = 'GroupMember'` | `MEMBER_NOT_FOUND` | 404 |
| `P2025` + `meta.modelName = 'Group'` | `NOT_FOUND` | 404 |

Sve ostalo ostaje **neprevedeno**. To je svjesno: generičko mapiranje P2002 u „već postoji“ pretvorilo bi pravu
grešku programiranja (npr. unique na `User.email`) u lažni domenski odgovor — isti razlog zbog kojeg `W2.37b`
nije dozvolio da svaki 403 postane „nemate dozvolu“. Test to tvrdi eksplicitno („leaves an unknown unique
conflict untranslated on purpose“).

Mapiranje je u `mapGroupsError`, tj. na **jednom** mjestu kroz koje prolaze sve servisne metode (`execute()`),
pa nijedan put ne može zaboraviti prevod.

### 2.2 Retry za key, jer je ishod bolji od 409

`createGroup` sada ponavlja **cijelu** transakciju do `maximumGroupKeyAttempts = 3` puta, ali samo kad je greška
baš `Group_key_key`. Svaki pokušaj preračuna key (`generateGroupKey`), pa drugi prolaz vidi commit-ovan red
konkurenta i uzima `it-support-2` — operacija se **završi uspjehom** umjesto da vrati 409.

Audit ne može biti dupli: zapis se piše unutar transakcije koja se ponavlja, pa neuspjeli pokušaj nestaje sa
rollbackom. Za ne-fallback grupu konflikt nastupa na `create`, tj. prije audita; test to i tvrdi („exactly one
creation audit“). Za fallback grupu ponavljanje je ionako isključeno — tamo se prvo uzima per-OJ lock (W2.13).

Ako se i poslije tri pokušaja izgubi trka (tri različita klijenta u istoj milisekundi), greška izlazi kao
`P2002` i `mapGroupsError` je prevodi u stabilan **409 `DUPLICATE_KEY`** — nikad 500.

### 2.3 Tijelo greške: `details` je jedino mjesto koje preživi žicu

Prvi CI prolaz ovog paketa (run `46280406309`) pao je na E2E specu `38` — i to na **W2.39** testu, ne na novom:
`USER_NOT_ELIGIBLE` je stigao bez `reason`. Uzrok nije bio W2.39 nego `mapGroupsError`: `details` su se
rasprostirala **na vrh** tijela, a `formatErrorResponse` propušta samo `{ code, message, details, requestId }`.
Unit testovi to nisu vidjeli jer čitaju `exception.getResponse()`, a ne standardizovano tijelo. Isto je važilo za
`blockers` (W2.12) i `flag` (W2.40) — klijent ih nikad nije dobio.

Tijelo je sada `details: { ...details, blockers? }`, isto kao kod organizacionih jedinica (`details.blockers`).
Novi `map-groups-error.spec.ts` tvrdi oblik kroz `toStandardErrorResponse`, tj. ono što klijent stvarno vidi, pa
ova klasa defekta više ne može proći kroz zeleni unit sloj.

**Naučeno o E2E okruženju (važno za sljedeće pakete).** E2E posao ne testira kod grane: `E2E_BASE_URL` je
varijabla repozitorija, a posao samo provjerava dostupnost tog **zajedničkog stacka**, koji se deploya iz
`master`-a. Zato spec koji tvrdi **novo ponašanje** pada dok se paket ne spoji i deploya — prvi CI prolaz ovog
paketa pao je upravo tako (spec `38`: `USER_NOT_ELIGIBLE` bez `reason`, jer je stack imao W2.39, a ne ovaj fix).
Dva pravila koja iz toga slijede:

1. **Oblik odgovora se tvrdi unit testom kroz `toStandardErrorResponse`** (kod grane), a E2E tvrdi **ponašanje**
   (status + `code`) i čita detalj preko `e2e/helpers/error-details.ts`, koji prihvata i `details.<key>` i
   staro mjesto na vrhu — pa spec prolazi i prije i poslije deploya.
2. **Prava konkurentska matrica ne ide u E2E**, nego u Postgres integraciju (`test:integration`), jer taj posao
   diže bazu iz koda grane. E2E bi na zajedničkom stacku mjerio prošli paket, ne ovaj.

### 2.4 Šta se ne dira

- **Bez `upsert`-a nad članstvom.** Dodavanje člana koji već postoji je domenski konflikt, ne idempotentna
  radnja; `upsert` bi sakrio dupli klik i vratio 201 za nešto što se nije dogodilo.
- **Bez generičkog hvatanja P2002/P2003.** Vidi 2.1.
- **Bez promjene retry politike za ostale greške.** Test „does not retry a different failure“ čuva tu granicu.

## 3. Acceptance (provjereno)

| Zahtjev iz nalaza | Dokaz |
| --- | --- |
| Konkurentni same-name create ne završava 500 | `create-group-key-retry.spec.ts` — prvi `create` padne na `Group_key_key`, drugi prolaz uzima `-2`, odgovor je 2xx |
| Duplicate add ne završava 500 | `groups.service.spec.ts` — P2002 na članstvu → `ConflictException` sa `MEMBER_ALREADY_EXISTS` |
| Deterministička matrica bez 500 | `e2e/tests/63-groups-ou-lifecycle.spec.ts` — 4 paralelna `POST /groups` i 2 paralelna dodavanja člana: svaki odgovor < 500 i tačno jedan od para je uspjeh; ključevi jedinstveni; članstvo postoji tačno jednom |
| Bez duplog audita | retry test — tačno jedan `group.created` zapis, za grupu koja je commit-ovana |
| Konkurentno obrisano članstvo/grupa nije 500 | P2025 → `MEMBER_NOT_FOUND` / `NOT_FOUND` (404), test na nivou mape |
| Ne mapira se svaki P2002 | „leaves an unknown unique conflict untranslated on purpose“ |
| Razlog konflikta stiže klijentu | `map-groups-error.spec.ts` — `details.reason`, `details.flag` i `details.blockers` kroz `toStandardErrorResponse` |

## 4. Dokazi lokalno

- `prisma-group-error.spec.ts` **11**, `create-group-key-retry.spec.ts` **4**, `map-groups-error.spec.ts` **5**,
  `groups.service.spec.ts` **17**, nova integracija **3** (skipped bez baze, kao i ostale).
- `groups|users|authorization|audit-log` **94 suite / 457 testova** zeleno (9 suite skipped bez baze).
- `nest build` i ESLint čisti; E2E `tsc --noEmit` čist; `run-isolated-integration` harness prolazi sa novim
  spekom na listi.
- Guardovi: `check-api-error-i18n` OK, `check-audit-policy-mocks` OK, `check-route-test-coverage` **142/350**
  (baseline **208**, bez promjene — `POST /groups` i `POST …/members/:userId` su već pokriveni uspjehom).
