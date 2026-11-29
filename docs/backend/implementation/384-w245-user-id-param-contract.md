# W2.45 — `BA-users-07`: `:userId` je cuid na svakoj ruti, ne UUID

- **Datum:** 2026-12-05
- **Grana:** `arena/864951a6-help-desk-enterprise`
- **Vrsta paketa:** BA nalaz (P2) — `BA-users-07`
- **Pogođeni moduli:** `users` (account-security rute), `notifications/preferences` (admin preference rute)
- **Migracije:** nema
- **Promjena javnog API ugovora:** `400 INVALID_ID` je sada jedini odgovor za malformisan `:userId` na tim rutama; ispravan id više ne dobija 400

## 1. Nalaz

`User.id` je `@default(cuid())` — 25 znakova, `c` + lower-case base36. Pet ruta je ipak parsiralo `:userId`
kao **UUID**:

| Ruta | Parametar |
| --- | --- |
| `GET /users/:userId/security` | `ParseUUIDPipe` |
| `POST /users/:userId/sessions/revoke-all` | `ParseUUIDPipe` |
| `POST /users/:userId/mfa/reset` | `ParseUUIDPipe` |
| `GET /users/:userId/notification-preferences` | `ParseUUIDPipe` |
| `DELETE /users/:userId/notification-preferences` | `ParseUUIDPipe` |

Posljedica nije kozmetička: **svaki** id koji API sam vrati (`GET /users`) padao je na tim rutama sa `400` prije
`OuAccessGuard`-a i provjere vlasništva. Admin nije mogao pregledati sigurnost računa, prekinuti sve sesije ni
resetovati MFA, a poruka greške je govorila o formatu koji korisnik ne kontroliše.

Isti defekt je `W2.17` (`BA-authentication-04`) zatvorio za `:sessionId` uvođenjem `CuidParamPipe`-a — ali
samo tamo; users i notification-preference rute su ostale na UUID parseru.

## 2. Korekcija

### 2.1 Jedan pipe, pet ruta

Sve pet ruta sada koriste postojeći `CuidParamPipe('userId')` iz `common/validation/cuid-param.pipe.ts`:

- prihvata `^c[0-9a-z]{19,29}$` (bounded: malo šire od v1 cuid-a, da promjena generatora ne obori žive rute),
- odbija UUID-oblik, `user-1`, upper-case i predugačke vrijednosti sa stabilnim **`400 INVALID_ID`**,
- imenuje parametar (`userId`), pa poruka kaže šta je neispravno.

Nije uveden novi `UserIdPipe`: `CuidParamPipe` je već ugovor za svaki Prisma cuid u putanji (`W2.17`), a drugi
identičan pipe bi bio drugo mjesto koje može odlutati. Ono što nalaz traži — „jedinstveni pipe usklađen sa Prisma
generatorom“ — sada je **jedan** pipe i **pet** ruta, provjereno kroz metadata ruta, ne kroz tekst izvora.

### 2.2 Zašto metadata, a ne grep

Novi `common/validation/user-id-param.contract.spec.ts` čita `ROUTE_ARGS_METADATA` za svaku od pet ruta i tvrdi
da pipe lista sadrži `CuidParamPipe`, a **ne** sadrži `ParseUUIDPipe`. Time ponovno uvođenje UUID parsera pada u
unit sloju, bez oslanjanja na E2E (koji radi na zajedničkom stacku deployanom iz `master`-a i mjerio bi prošli
paket — vidi `380` §2.3).

## 3. Acceptance (provjereno)

| Zahtjev | Dokaz |
| --- | --- |
| Isti stvarni user ID prolazi svaki users endpoint | `user-id-param.contract.spec.ts` — svih 5 ruta deklarišu `CuidParamPipe`, `ParseUUIDPipe` nigdje; `CuidParamPipe('userId').transform(<cuid>)` vraća isti id |
| Malformed/oversized ID daje kontrolisan 400 | isti spek — UUID oblik, `user-1`, upper-case, 41-znakovni id i prazan string → `BadRequestException` sa `code: 'INVALID_ID'` |
| Nema regresije: stari parser bi odbio ispravan id | isti spek — `ParseUUIDPipe` na cuid baca `BadRequestException` (sidro nalaza) |
| Isto važi i za admin preference rute | iste tvrdnje za `GET`/`DELETE /users/:userId/notification-preferences` |

## 4. Dokazi lokalno

- `user-id-param.contract.spec.ts` **8** (5 ruta + 3 pipe/regresijske tvrdnje).
- `users|notifications|validation|authentication` **130 suite / 844 testa** zeleno (11 skipped — Postgres
  integracije bez baze).
- `nest build`, ESLint, `wiring:check` (**99 controllera / 635 ruta**) i `check-api-error-i18n` (`INVALID_ID` je
  preveden u bs/en) čisti; route coverage **142/350** bez promjene baseline-a.

## 5. Naučeno / sljedeće

- **Ugovor o identifikatoru je jedan po tipu id-a.** Kad `W2.17` popravi `:sessionId`, ista greška može stajati
  na `:userId`; zato ovaj spek čita **sve** rute koje uzimaju `userId`, a ne samo one iz nalaza.
- **E2E ne bi uhvatio ovaj defekt** — admin security rute nisu pokrivene nijednim E2E scenarijem (`37` testira
  `/auth/security`, ne `/users/:id/security`). Ako se doda scenarij, mora ići poslije merge-a (stack se deploya iz
  `master`-a) ili tvrditi samo oblik greške.
- Preostali `ParseUUIDPipe` u repou (ako se pojavi) treba tretirati kao isti nalaz: `User.id` je cuid, pa UUID
  parser na njemu uvijek znači 400 za ispravan id.
