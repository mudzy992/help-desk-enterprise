# W2.46 — `BA-users-08`: hard delete ima ugovor, ne FK grešku

- **Datum:** 2026-12-06
- **Grana:** `arena/864951a6-help-desk-enterprise`
- **Vrsta paketa:** BA nalaz (P2) — `BA-users-08`
- **Pogođeni moduli:** `users` (delete)
- **Migracije:** nema
- **Promjena javnog API ugovora:** `DELETE /users/:id` sada vraća `409 DELETE_RESTRICTED` sa
  `details.blockers` za historijske reference; ranije je u tim slučajevima padao na `P2003`/500

## 1. Nalaz

`deleteUser` je pitao jedno pitanje — „ima li otvorenih tiketa?“ — i ostatak prepuštao bazi. Stvarni
historijski račun se pojavljuje i u redovima čiji je FK `onDelete: Restrict`, pa je `DELETE` padao na
sirovom Prisma `P2003` **unutar** transakcije, poslije `recordUserChange`: klijent dobije 500, a
operater nema ni inventar ni objašnjenje. Koje relacije blokiraju bilo je implicitno u schemi, pa je
dodavanje modela tiho mijenjalo ponašanje.

`Restrict` relacije prema `User` (sedam, provjereno skeniranjem schemae):

| Relacija | Polje |
| --- | --- |
| `Ticket` | `requesterId` |
| `TicketTimeLog` | `userId` |
| `TicketAttachment` | `uploadedByUserId` |
| `TicketCsat` | `submittedByUserId` |
| `TicketConfidentialGrant` | `grantedByUserId` |
| `ProblemResolutionRun` | `actorUserId` |
| `BreakGlassEvent` | `actorUserId` |

`Cascade` redovi odlaze s računom, a `SetNull` čuva historiju bez reference — nijedno od toga nije
odluka operatera, pa se ne broji kao blokada.

## 2. Korekcija

### 2.1 Jedan inventar, jedan kod

Novi `user-delete-dependencies.ts` je **jedini** izvor istine: lista relacija (model + FK polje +
`User` polje za `_count`), čista odluka `userDeleteBlockers(counts)` i `userDeleteDependencyCountSelect()`
koji hrani isti `findUnique` koji delete već radi — bez dodatnih upita.

`deleteUser` sada:

1. zadržava `HAS_OPEN_TICKETS` za otvorene tikete (akciona poruka ostaje),
2. sabere `Restrict` inventar i, ako išta drži redove, baca **`DELETE_RESTRICTED`** sa
   `details.blockers = [{ kind, count }]`,
3. tek onda piše audit i briše red.

`Ticket.requesterId` se broji **odvojenim** upitom: isti `_count` ključ već nosi *filtrirani* broj
otvorenih tiketa, a Prisma ne može odgovoriti na dva različita pitanja pod jednim ključem. Plain
`true` u `_count` bi tiho zamijenio filtrirani broj totalom — zato je relacija označena
`countedSeparately` i `userDeleteDependencyCountSelect()` je preskače.

### 2.2 Inventar se ne može razići sa schemom

`user-delete-dependencies.spec.ts` **čita `prisma/schema/*.prisma`**, izračuna sve relacije prema
`User` koje baza ne bi pustila (`onDelete: Restrict`, ili required relacija bez pravila — Prisma
default je `Restrict`) i poredi ih sa deklarisanom listom. Novi model sa `Restrict` relacijom obara
test sa imenom relacije, umjesto da vrati 500 u produkciji. Drugi test provjerava i `User` stranu:
deklarisano `userField` mora stvarno postojati i biti tog modela, da `_count` ne bi bio laž.

### 2.3 Oblik greške

`UsersError` sada nosi `details`; `mapUsersError` ih stavlja pod `details` (ne na vrh tijela, jer
`formatErrorResponse` propušta samo `code/message/details/requestId` — lekcija iz `W2.41`). Test to
tvrdi kroz `toStandardErrorResponse`, tj. ono što klijent stvarno vidi.

### 2.4 Životni ciklus

Nalaz preferira deaktivaciju/anonimizaciju. Hard delete ostaje izuzetak kakav je i bio, ali sada
**dokumentovan** izuzetak: 409 sa inventarom, bez 500 i bez polovičnog audita.

## 3. Acceptance (provjereno)

| Zahtjev | Dokaz |
| --- | --- |
| Fixture za svaku restriktivnu relaciju → dokumentovan 409 | `delete-user.spec.ts` — `it.each(userDeleteRestrictiveRelations)` (7 slučajeva) tvrdi `DELETE_RESTRICTED` + `details.blockers` sa `count` |
| Bez 500 | isti testovi: greška je `UsersError`, mapiranje daje 409 (`map-users-error.spec` kroz `toStandardErrorResponse`) |
| Bez parcijalnog audit zapisa | isti testovi: `recordUserChange` nije pozvan, `user.update` (bump) i `user.delete` nisu pozvani |
| Ponašanje se ne mijenja tiho sa novom relacijom | schema-drift test poredi izračunat set sa deklarisanim |
| Otvoreni tiketi zadržavaju svoj kod | `delete-user.spec` — `HAS_OPEN_TICKETS` i dalje izlazi kad su otvoreni tiketi razlog |

## 4. Dokazi lokalno

- `user-delete-dependencies.spec.ts` **10** (uključuje schema-drift i `_count` pokrivenost),
  `delete-user.spec.ts` **13** (7 relacija + open-ticket slučaj), `map-users-error.spec.ts` **5**.
- `users` **31 suite / 170 testa** zeleno (10 skipped — Postgres integracije bez baze).
- `nest build`, ESLint, `wiring:check` (**99 controllera / 635 ruta**), `check-api-error-i18n`,
  `check-audit-policy-mocks` i route coverage **142/350** (baseline **208**) čisti.

## 5. Naučeno / sljedeće

- **FK pravilo je ugovor.** Ako model ima `Restrict` prema `User`, delete mora imati stavku u inventaru;
  zato drift test čita schemu, a ne komentare.
- **Jedan `_count` ključ = jedno pitanje.** Filtrirani i totalni broj iste relacije ne mogu živjeti pod
  istim imenom; miješanje je tiho pokvarilo open-ticket provjeru dok ga test nije uhvatio.
- **Sljedeći korak (dokumentovan, ne prećutan):** `BA-users-09` (audit delete-a kopira e-mail bez
  privacy politike) i eventualno prebacivanje UI toka sa delete na deactivate/anonymize kao zadani put.
