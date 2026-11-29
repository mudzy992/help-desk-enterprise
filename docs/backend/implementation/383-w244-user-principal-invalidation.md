# W2.44 — `BA-users-06`: korisnička invalidacija je durable, ne poslije commita

- **Datum:** 2026-12-04
- **Grana:** `arena/864951a6-help-desk-enterprise`
- **Vrsta paketa:** BA nalaz (P2) — `BA-users-06`
- **Pogođeni moduli:** `users` (role grant/revoke, update, delete), `common/principal-context` (strogi publish)
- **Migracije:** nema (postojeći `OutboxMessage`)
- **Promjena javnog API ugovora:** nema

## 1. Nalaz

Grant, revoke i deaktivacija su commitovali red, a onda **poslije** commita tražili od
`@Optional()` `PrincipalContextInvalidator`-a da bumpa `authzVersion`, pomjeri pokazivač i obavijesti sockete. Taj poziv
guta sve greške (ispravno za request path), nema outbox i **jest** mjesto gdje verzija nastaje — pa pad ili Redis ispad
između commita i poziva ostavlja stari grant dohvatljivim cijeli TTL, dok je API već odgovorio 2xx. Kod `deleteUser` je
dodatno bump nemoguć poslije brisanja, pa je pokazivač zavisio isključivo od tog gayenog poziva.

Grupe su isti defekt dobile durable rješenje u `W2.43`; ovaj paket ga prenosi na korisničke staze, sa jednom razlikom:
obrisan račun nema šta da bumpa, pa dispečer publishuje `null` (skidanje pokazivača).

## 2. Korekcija

### 2.1 Verzija i namjera u istoj transakciji

`backend/src/modules/users/user-principal-invalidation.ts` uvodi namespace `authz.user` (topic
`cache.invalidate.authz.user`), jednu poruku po računu (`key = user:<id>`) i commitovanu verziju kao `revision`.

| Put | Šta se sada dešava u transakciji |
| --- | --- |
| `assignUserRole` | grant + `bumpUserAuthzVersion` + poruka (samo kad je grant stvarno nov) |
| `removeUserRole` | delete role + audit + bump + poruka |
| `updateUser` | izmjena + audit + bump + poruka (samo kad polja stvarno mijenjaju stanje) |
| `deleteUser` | audit + **bump + poruka prije** `DELETE`-a (poslije reda nema) |

`bumpUserAuthzVersion` vraća `null` samo za `P2025` (red je u međuvremenu obrisan); svaka druga greška obara transakciju,
pa „usput neočekivano“ ne može proći kao uspjeh.

### 2.2 Strogi publish i vidljiv dead-letter

`UserPrincipalInvalidationDispatcher` (obavezan provider `UsersModule`-a) drenira namespace i koristi
`PrincipalContextInvalidator.publishCommittedUserInvalidation`: Redis nije spreman → baca, pa outbox pamti
`attempts`/`lastError`/`nextAttemptAt` i na kraju `DEAD_LETTER`. Verzija se čita **na dostavi**; nepostojeći račun se ne
preskače nego publishuje `null`, što je tačno ono što obrisanom računu treba.

Request path zadržava brzu putanju, ali sada sa commitovanom verzijom (`notifyUserChanged`), pa nema drugog bumpa i nema
ničega što se može izgubiti: ista namjera je već red.

### 2.3 Obim

Durable put pokriva **autorizacione** staze (grant, revoke, deaktivacija/premještaj, brisanje) — tačno ono što acceptance
imenuje („stari grant poslije revoke/deactivate“). Kredencijalne staze (`resetTemporaryPassword`,
`link`/`unlinkDirectoryIdentity`) zadržavaju brzu putanju: one već commit-uju prekid sesija/kredencijala u transakciji
(`W2.22` `AccountSecurityBoundary`), a njihov cache/socket efekat prati `BA-authentication-*`. To je zapisano u §5 kao
sljedeći korak, ne prećutano.

## 3. Acceptance (provjereno)

| Zahtjev | Dokaz |
| --- | --- |
| Stari grant nije dohvatljiv poslije revoke/deaktivacije ni kad Redis padne | bump je u transakciji mutacije (`remove-user-role.spec` — poruka i `revision 6` sa istim tx klijentom; `update-user.spec` — bump pa `invalidatePrincipal('user-1', 2)`) |
| Retry signal | dispatcher spec — pad publish-a se prosljeđuje outboxu |
| Dead-letter signal | dispatcher spec — nečitljiv ključ dead-letteruje odmah; neuspjeh Redis-a ide u retry (mehanika `PENDING`→`DEAD_LETTER` pokrivena `transactional-outbox.integration.spec` i `W2.43` integracijom istog obrasca) |
| Brisanje skida pokazivač | dispatcher spec — `publish(userId, null)` za obrisan račun |
| Nema drugog bumpa | `users.service.invalidatePrincipal` šalje `notifyUserChanged(userId, committed)`, ne `invalidateUser` |
| Bez obaveznog `@Optional` providera | `UserPrincipalInvalidationDispatcher` je obavezan provider; `app.module.spec` i `worker.module.spec` kompajliraju |

## 4. Dokazi lokalno

- `user-principal-invalidation.spec.ts` **5**, `user-principal-invalidation.dispatcher.spec.ts` **5**,
  `users` **31 suite / 152 testa** zeleno (2 suite skipped — Postgres integracije bez baze).
- `nest build`, ESLint i `wiring:check` (**99 controllera / 635 ruta**) čisti; `app.module.spec`/`worker.module.spec` zeleni.
- Guardovi: `check-api-error-i18n` OK, `check-audit-policy-mocks` OK, route coverage **142/350** (baseline **208**).

## 5. Naučeno / sljedeće

- **Isti obrazac, drugi modul.** `W2.43` (grupe) i ovaj paket dijele mehaniku (`CacheInvalidationService` +
  `publishCommittedUserInvalidation`); razlika je samo u tome šta „nema reda“ zna (grupe: preskoči, račun: skini pokazivač).
- **Kredencijalne korisničke staze ostaju na brzoj putanji.** Ako se pokaže da im treba ista garancija, dodavanje je
  mehaničko: `bumpUserAuthzVersion` + `scheduleUserPrincipalInvalidation` u njihovu postojeću transakciju.
- **Anonimizacija** briše `group_member` redove i mijenja račun; ona ima svoj invalidation tok i prati je privacy audit.
