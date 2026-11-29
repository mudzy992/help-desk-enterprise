# W2.43 — `BA-groups-08`: invalidacija članstva je durable događaj, ne dobra namjera

- **Datum:** 2026-12-03
- **Grana:** `arena/864951a6-help-desk-enterprise`
- **Vrsta paketa:** BA nalaz (P2) — `BA-groups-08` (posljednji u nizu „Grupe“)
- **Pogođeni moduli:** `groups` (add/remove/delete članstva), `common/principal-context` (strogi publish)
- **Migracije:** nema (koristi postojeći `OutboxMessage`)
- **Promjena javnog API ugovora:** nema

## 1. Nalaz

Tri stvari su bile istinite u isto vrijeme:

| Mjesto | Problem |
| --- | --- |
| `GroupsService` | `PrincipalContextInvalidator` je `@Optional()` — bez njega membership promjena commit-uje, a nikoga ne obavijesti |
| `delete` | `invalidateUsers` je hvatao **cijelu** batch grešku (`catch {}`) i zvao se tek **poslije** commita |
| `addMember` / `removeMember` | bump `authzVersion`-a je u transakciji, ali pomicanje cache pokazivača i socket obavijest su best-effort poziv poslije commita |

`PrincipalContextInvalidator` sâm guta DB i Redis greške (`notifyUserChanged`, `invalidateUsers`), što je ISPRAVNO za request path — mutacija koja je commit-ovala ne smije pasti zbog keša. Ali kad je to **jedini** put, posljedica nije „kasnije“, nego „nikad“: Redis padne, proces se restartuje između commita i poziva, ili batch padne i proguta se — i niko ne zna da članstvo više nije propagirano. Nema retryja, nema zapisa, nema signala operatoru.

Kod **brisanja grupe** to je i sigurnosna rupa, ne samo propuštena optimizacija: bump je bio dio istog, gayenog poziva poslije commita. Pad između commita i bumpa ostavlja svakog člana sa važećim keširanim kontekstom i membershipom koji više ne postoji.

`W2.25` je za membership **remove** već isporučio durable dio (room revoke kroz `groups.membership-revoke`), ali pokazivač principala, socket obavijest i sve što radi `delete` ostali su na starom putu. `W2.32` je isti obrazac (outbox + strogi publish) već uveo za role.

## 2. Korekcija

### 2.1 Namjera je red, ne poziv

Novi `backend/src/modules/groups/group-membership-invalidation.ts` uvodi namespace
`authz.group-membership` (topic `cache.invalidate.authz.group-membership`) i jednu poruku **po subjektu**
(`key = user:<id>`): gubitak jedne od pet grupa i dalje zahtijeva jedno ponovno čitanje istog principal
konteksta. Poruka se piše `CacheInvalidationService.schedule`-om **unutar** transakcije koja je već
commitovala članstvo, sa `revision` = `authzVersion` koji je ta ista transakcija upravo upisala.

- `addGroupMember`: bump i poruka u istoj transakciji; odbijeno dodavanje (409/404/`USER_NOT_ELIGIBLE`) ne
  ostavlja ni poruku ni bump.
- `removeGroupMember`: uz postojeći room-revoke intent (W2.25) sada i principal intent — dvije različite
  posljedice, dvije poruke.
- `deleteGroup`: **bump je preseljen u transakciju brisanja** (`bumpMemberAuthzVersions`: jedan `updateMany`
  + jedno čitanje verzioniраних redova), a poruka po članu se piše prije `DELETE`. Pad poslije commita zato
  više ne može ostaviti članstvo efektivnim: verzija je commitovana, a namjera je red.

`revision` je dedupe ključ (`CacheInvalidationService` koristi `<revision>:<sha256(key)>`), pa
re-add → ponovni remove proizvodi novu poruku, a ponovljeni pokušaj iste verzije ne pravi duplikat.
`authzVersion` se čita **na dostavi**, ne vjeruje se payloadu.

### 2.2 Strogi publish, pa retry, pa dead-letter

`PrincipalContextInvalidator.publishCommittedUserInvalidation(userId, version)` je nova, **stroga**
varijanta `notifyUserChanged`-a: `requireCacheClient()` (Redis nije spreman → greška, ne tiho preskakanje),
tombstone sa commitovanom verzijom, pa socket obavijest; ako kanal nije dostupan, **baca**.

Novi `GroupMembershipInvalidationDispatcher` (registrovan u `GroupsModule`, bez `@Optional`) drenira
namespace svake 3 s kroz `CacheInvalidationService.dispatchOne`, pa greška završi u outboxu:

| Ishod | Šta baza pamti |
| --- | --- |
| Redis nedostupan | `PENDING`, `attempts + 1`, `lastError`, eksponencijalni `nextAttemptAt` |
| 20 neuspjeha | `DEAD_LETTER` sa `lastError` — red ostaje vidljiv i replay-abilan kroz postojeći outbox admin tok |
| korisnik obrisan | poruka se preskače (nema šta keširati) i označi `SUCCEEDED` |
| nečitljiv ključ | `DEAD_LETTER` odmah — 20 pokušaja neće pretvoriti ključ u user id |

Request path zadržava brzu putanju (`notifyUserChanged`) kad je invalidator prisutan: ona sada **ne može
ništa izgubiti**, jer je ista namjera već red. Zato `@Optional()` na tom provideru više nije sigurnosna
zavisnost — dostava visi o obaveznom dispatcheru.

### 2.3 Šta se ne dira

- **Bez sinhronog poziva u transakciji.** Redis unutar transakcije držao bi DB lock dok Pub/Sub ne odgovori;
  namjera je red upravo zato da mreža ne bude u transakciji.
- **Bez novog stanja članstva / soft-delete-a.** Nalaz je o dostavi obavijesti, ne o životnom ciklusu reda.
- **Bez generičkog hvatanja grešaka u dispatcheru.** Svaka greška je retry; „progutaj i nastavi“ je defekt
  koji ovaj paket uklanja.
- **Anonimizacija** (`anonymization.service`) ima svoj invalidation tok i vodi ga privacy audit
  (`BA-privacy-*`); ovdje se ne dira, ali je u §5 zapisano da dijeli isti obrazac.

## 3. Acceptance (provjereno)

| Zahtjev iz nalaza | Dokaz |
| --- | --- |
| Redis pad ne ostavlja članstvo efektivnim | bump je commitovan u transakciji članstva (`groups.service.spec` — poruka i bump zajedno; `delete-group-scope`/`group-delete-dependencies` — `members` sa verzijama u ishodu), pa keš ključ starije verzije nije dohvatljiv ni bez ijedne obavijesti |
| Retry signal | `group-membership-invalidation.dispatcher.spec.ts` — pad publish-a se **prosljeđuje** outboxu (ne guta); Postgres integracija: `PENDING`, `attempts 1`, `lastError`, budući `nextAttemptAt` |
| Dead-letter signal | ista integracija: poslije iscrpljenog budžeta `DEAD_LETTER` sa `lastError` koji imenuje uzrok; jedinični test: nečitljiv ključ dead-letteruje odmah |
| Bez obaveznog `@Optional` providera | `GroupMembershipInvalidationDispatcher` je obavezan provider `GroupsModule`-a; `app.module.spec` i `worker.module.spec` kompajliraju modul |
| Odbijena promjena ne piše ništa | `groups.service.spec` (409 → nula `schedule`, nula bump-a) i integracija (duplikat članstva → nula poruka) |
| Obavijest nosi commitovanu verziju, ne drugu | jedinični test dispatcher-a (payload `revision` ≠ verzija u bazi → publish ide sa verzijom iz baze); integracija (payload `revision` = `authzVersion` poslije upisa) |

## 4. Dokazi lokalno

- `group-membership-invalidation.spec.ts` **7**, `group-membership-invalidation.dispatcher.spec.ts` **5**,
  `principal-context-invalidator.committed-publish.spec.ts` **4**, `groups.service.spec.ts` **23**
  (tri nova W2.43 testa + prepravljen delete test na commitovane verzije).
- `groups|rbac|authorization|audit-log|websocket|principal-context|cache-invalidation|outbox` —
  **109 suite / 628 testa** zeleno; **23 suite skipped** (Postgres integracije; lokalno nema baze),
  uključujući novi `group-membership-invalidation.integration.spec.ts` (**3**) registrovan u
  `backend/scripts/run-isolated-integration.mjs` (harness **24/24**).
- `nest build`, ESLint i `wiring:check` (**99 controllera / 635 ruta**) čisti; `app.module.spec` +
  `worker.module.spec` kompajliraju `GroupsModule` sa obaveznim dispatcherom.
- Guardovi: `check-api-error-i18n` OK, `check-audit-policy-mocks` OK, `check-route-test-coverage`
  **142/350** (baseline **208**, bez promjene — nema novih ruta).

## 5. Naučeno / za sljedeće pakete

- **„Best effort“ je prihvatljiv samo dok postoji durable kopija.** Kad je poziv poslije commita jedini nosilac
  sigurnosne posljedice, on nije best effort nego jedina tačka otkaza — a `catch {}` je čini nevidljivom.
- **Verzija prije pokazivača.** Bump u istoj transakciji i poruka u istoj transakciji daju svojstvo koje se
  lako dokaže: keš starije verzije nije dohvatljiv, bez obzira na to kada (i da li) je obavijest stigla.
- **Isti obrazac čeka anonimizaciju** (`anonymization.service` briše `groupMember` redove) i svaki budući
  producent membership promjena: ako piše `group_member`, dužan je da u istoj transakciji zakaže ovu poruku.
- `W2.25` room-revoke i ovaj principal-invalidate su **dva** događaja i ne treba ih spajati: jedan gasi
  Socket.IO sobu, drugi pomjera pokazivač konteksta i prekida sesije.
