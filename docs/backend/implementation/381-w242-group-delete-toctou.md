# W2.42 — `BA-groups-07`: brisanje grupe zaključava red, assignment ne može tiho ostati bez grupe

- **Datum:** 2026-12-02
- **Grana:** `arena/864951a6-help-desk-enterprise`
- **Vrsta paketa:** BA nalaz (P2) — `BA-groups-07`
- **Pogođeni moduli:** `groups` (delete), `tickets` (mapa grešaka assignmenta)
- **Migracije:** nema
- **Promjena javnog API ugovora:** nema novih kodova; `DELETE /groups/:id` u trci sada vraća `409
  HAS_DEPENDENCIES` (ranije je tiho prošao), a `POST /tickets` u trci vraća postojeći `404
  HANDLER_GROUP_NOT_FOUND` (ranije je pao na FK-u)

## 1. Nalaz

`assertGroupDeletable` je brojao aktivne tikete **unutra** transakcije, ali `count` ne zaključava
**buduće** assignmente. `Ticket.assignedGroupId` je `onDelete: SetNull`, pa je prozor bio stvaran:

| Korak | Transakcija A (delete) | Transakcija B (assignment) |
| --- | --- | --- |
| 1 | `count(activeTickets where assignedGroupId = G)` → 0 | — |
| 2 | — | `UPDATE Ticket SET assignedGroupId = G` |
| 3 | `DELETE FROM Group WHERE id = G` | — |
| 4 | commit | commit → tiket ostaje bez grupe, iako ga je korisnik svjesno dodijelio |

To nije kozmetika: pravilo „grupa sa aktivnim tiketima se ne briše“ je postojalo upravo zato da se
aktivni rad ne odveže. `SetNull` je tihi ishod — niko ne dobija grešku, a tiket izgubi handlera. Isti
oblik read-before-write defekta kao `W2.41`, samo sa cascadeom umjesto unique indeksa.

## 2. Korekcija

### 2.1 `FOR UPDATE` na redu grupe, prije inventara

Novi `backend/src/modules/groups/lock-group-for-delete.ts` izvršava

```sql
SELECT "id" FROM "Group" WHERE "id" = $1 FOR UPDATE
```

unutar iste transakcije, **prije** `assertGroupDeletable`. Rješenje radi u oba smjera jer
PostgreSQL pri svakom upisu djeteta sa FK-om uzima `FOR KEY SHARE` na redu roditelja:

| Situacija | Šta baza radi | Ishod |
| --- | --- | --- |
| Assignment je već upisao tiket i nije commit-ovao | drži `KEY SHARE` → `FOR UPDATE` **čeka** | poslije lock-a ponovni inventar vidi tiket → `409 HAS_DEPENDENCIES`, ništa nije obrisano |
| Assignment krene poslije našeg lock-a | FK provjera **čeka** nas | brisanje commit-uje, FK padne (`P2003`) → assignment odbijen (`404 HANDLER_GROUP_NOT_FOUND`) |
| Grupa je nestala između prvog čitanja i lock-a | `SELECT … FOR UPDATE` vraća nula redova | `404 NOT_FOUND`, umjesto `P2025`/500 iz `delete` |

Nijedan ishod nije tihi `SetNull`. Isti obrazac već koristi `Asset` (`assets.service.remove`: „the row
lock serializes hard-delete against concurrent FK-backed link creation; all business links fail
closed“), pa nema novog koncepta u sistemu.

### 2.2 Lock redoslijed: OJ (advisory) → red

Lock se uzima **unutar** `withGroupFallbackLock` (per-OJ `pg_advisory_xact_lock` iz `W2.13`), jer
inventar broji i fallback grupe. Redoslijed je time isti kao u `updateGroup` (OJ → red), pa dvije
staze ne mogu jedna drugu zaglaviti. Alternativa — zaključavanje reda prije OJ locka — otvorila bi
klasičan deadlock između `PATCH /groups/:id` i `DELETE /groups/:id` na istom OU.

### 2.3 Ponovno čitanje poslije locka

`loadGroupRecord` se zove drugi put **poslije** locka (`locked`), i audit `before` blok, broj članova
i `impact` čitaju se iz tog svježeg zapisa. Bez toga bi audit pisao stanje koje je čekanje na lock
učinilo zastarjelim (npr. član koji je u međuvremenu dodat). Prvo čitanje ostaje jer se iz njega
uzima `organizationalUnitId` za OJ lock — red se tada još ne drži.

### 2.4 Druga strana trke: `P2003` na `assignedGroupId` je 404, ne 409

Kad brisanje pobijedi, `POST /tickets` padne na FK-u i `mapTicketError` bi ga prijavio kao `409
RESOURCE_IN_USE` — poruku koja opisuje **brisanje**, dok korisnik upravo kreira tiket. Novi
`ticket-group-reference-error.ts` prepoznaje isključivo `P2003` čiji `meta.field_name` /
`modelName` / `message` pominje `assignedGroupId` i prevodi ga u postojeći `404
HANDLER_GROUP_NOT_FOUND` („grupa koju ste izabrali više ne postoji“). Svaki drugi `P2003` ostaje
nepreveden i diže se dalje — ista granica kao kod `W2.41` (mapiraj **konkretan** constraint, ne
„svaki P2002/P2003“).

### 2.5 Šta se ne dira

- **Bez lifecycle kolone `DELETING`.** Nalaz je nudio „lifecycle state ili lock/revision protokol“;
  lock je manji, bez migracije i bez novog polja koje bi svaki read morao provjeravati.
- **Bez soft-delete-a grupa.** Mijenja semantiku svih postojećih upita i audit ugovora.
- **Bez oslanjanja na `count` u aplikaciji.** Jedina garancija je red u bazi; test to i tvrdi.

## 3. Acceptance (provjereno)

| Zahtjev iz nalaza | Dokaz |
| --- | --- |
| Paralelni assignment pa delete → validan assignment + odbijen delete | `group-delete-assignment-race.integration.spec.ts` (Postgres): tiket commit-ovan dok delete čeka → `GroupsError HAS_DEPENDENCIES` sa `activeTickets: 1`; grupa i `assignedGroupId` netaknuti |
| Paralelni delete pa assignment → delete + odbijen assignment | isti spek, drugi test: delete drži red i briše ga → assignment pada na `P2003`, `mapTicketError` daje `404 HANDLER_GROUP_NOT_FOUND`, nula tiketa sa tom grupom |
| Nikad tihi `SetNull` | oba testa tvrde finalno stanje u bazi (grupa postoji + tiket vezan, ili grupa ne postoji + nula vezanih tiketa) |
| Finalni blocker check neposredno uz delete | `groups.service.spec.ts` „locks the group row before it counts dependencies (W2.42)“ — `$queryRaw` prije `count`, tvrđeno kroz `invocationCallOrder` |
| Assignment commit-ovan dok delete čeka ulazi u inventar | `groups.service.spec.ts` „refuses the delete when an assignment committed while the lock was awaited (W2.42)“ → `ConflictException` sa brojem |
| Grupa nestala prije lock-a nije 500 | `groups.service.spec.ts` „answers not found when the group disappeared before the lock (W2.42)“ → `NotFoundException` |
| Samo FK na `assignedGroupId` se prevodi | `ticket-group-reference-error.spec.ts` (**5**) — drugi `P2003`, `P2025`, obična greška i `TicketsError` prolaze nepromijenjeni |

## 4. Dokazi lokalno

- `groups.service.spec.ts` **20**, `ticket-group-reference-error.spec.ts` **5**;
  `npx jest src/modules/groups` — **16 suite / 20 testova** u `groups.service.spec.ts`, svi zeleni.
- `groups|tickets|authorization|audit-log` — **190 suite / 1053 testa** zeleno; **23 suite skipped**
  (sve Postgres integracije, jer lokalno nema baze — uključujući novi
  `group-delete-assignment-race.integration.spec.ts`; registrovan u
  `backend/scripts/run-isolated-integration.mjs`, harness prolazi).
- `nest build` i ESLint čisti.
- Guardovi: `wiring:check` **99 controllera / 635 ruta**; `check-api-error-i18n` OK;
  `check-audit-policy-mocks` OK; `check-route-test-coverage` **142/350** (baseline **208**, bez
  promjene — `DELETE /groups/:id` je već pokriven uspjehom).

## 5. Naučeno / za sljedeće pakete

- **`$queryRaw` u test-double-u.** Svaki fake `deleteGroup`-a sada mora vratiti neprazan red na
  `$queryRaw`, inače helper diže `GroupsError NOT_FOUND`. Četiri postojeća speka su dopunjena.
- **Postgres lock semantika je dokaz koji unit test ne može dati.** Zato tvrdnja o „nikad tihom
  `SetNull`-u“ živi u `*.integration.spec.ts`: E2E stack se deploya iz `master`-a i mjerio bi prošli
  paket (vidi `380` §2.3), a unit test ne vidi red u bazi.
- **Lock redoslijed je dio ugovora.** Svaki novi lock u `groups` modulu ide poslije OJ advisory
  locka; suprotno bi vratilo deadlock koji je `W2.13` uklonio.
