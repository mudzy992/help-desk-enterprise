# W2.40 — `BA-groups-05`: oznaka problem/CAB grupe se ne gasi naslijepo

- **Datum:** 2026-12-01
- **Grana:** `arena/864951a6-help-desk-enterprise`
- **Vrsta paketa:** BA nalaz (P2) — `BA-groups-05`
- **Pogođeni moduni:** `groups` (write put), `problems` i `changes` (samo čitanje uslova)
- **Migracije:** nema
- **Novi kod:** `409 FLAG_IN_USE` sa `details.blockers` i `details.flag`

## 1. Nalaz

`PATCH /groups/:id` je slobodno mijenjao `isProblemGroup` i `isCabGroup`. Te dvije kolone nisu opis grupe —
one su **prekidač modula** i ulaz u dvije različite politike:

| Oznaka | Gdje se čita | Šta se pokvari gašenjem |
| --- | --- | --- |
| `isProblemGroup` | `problem-access.service.hasProblemGroup()`, `problems.service` (dodjela), `problem-handoff.service` (prijem) | modul problema se sam ugasi; živi problem ostane vezan za grupu koja više ne smije primati probleme ni handoff-e |
| `isCabGroup` | `change-access.service.isEnabled()`/`hasCabGroup()`, `changes.service` (kreiranje sa CAB-om), `isCabMember` | modul promjena se sam ugasi; promjena koja pokazuje na tu CAB grupu ostane bez grupe koja glasa |

Aktivni proces je dakle mogao ostati vezan za grupu koja više nije eligible, a instalacija je mogla izgubiti
**posljednju** problem/CAB grupu i time promijeniti access fallback semantiku — bez ijedne poruke i bez ijednog
audita o posljedici.

## 2. Korekcija

### 2.1 Preflight sa impact countom

Novi `backend/src/modules/groups/group-flag-lifecycle.ts` ima tri sloja:

1. `groupFlagBlockers(flag, counts)` — **čista** odluka; testira se bez baze. Redoslijed blokatora je stabilan:
   prvo konkretan posao (problemi, handoff-i, promjene), pa „ovo je posljednja grupa“.
2. `collectGroupFlagCounts(client, {groupId, flag})` — broji **samo** relacije koje data oznaka traži (CAB
   provjera ne plaća problem upite); „aktivan“ je isti pojam kao u inventaru brisanja:
   `terminalProblemStatuses` / `terminalChangeStatuses` iz `groups.constants.ts`, koje sada dijele oba puta
   (W2.12 inventar i ovaj preflight), pa se ekrani ne mogu razići.
3. `assertGroupFlagCanBeCleared(...)` — baca `GroupsError('FLAG_IN_USE')` sa `blockers` (isti oblik kao
   `HAS_DEPENDENCIES` iz W2.12) i `details.flag`, što `mapGroupsError` pretvara u **409**.

Blokatori:

| Kind | Znači | `count` |
| --- | --- | --- |
| `openProblems` | problemi na grupi koji nisu `RESOLVED`/`CLOSED`/`CANCELLED` | broj problema |
| `pendingHandoffs` | `ProblemHandoff` sa `toGroupId = grupa` i `status = PENDING` | broj handoff-a |
| `openChanges` | promjene sa `cabGroupId = grupa` koje nisu `CLOSED`/`REJECTED`/`CANCELLED` | broj promjena |
| `lastProblemGroup` | nema druge problem-grupe | broj preostalih grupa sa oznakom |
| `lastCabGroup` | nema druge CAB grupe | broj preostalih grupa sa oznakom |

### 2.2 Gdje se provjera izvršava

U `update-group.ts`, **unutar** postojeće transakcije i **samo** kad se oznaka stvarno gasi
(`current.isX && !next.isX`). Provjera je pod novim `withGroupFlagLock(client, groupId, …)`
(`pg_advisory_xact_lock`, ključ `group-flag:<id>`), jer je gašenje read-count-write: bez lock-a dvije
istovremene izmjene mogu obje pročitati „postoji još jedna grupa iste oznake“ i onda je obje ugasiti — i
instalacija ostane bez ijedne eligible grupe. Lock je per grupa, uzet unutar transakcije, pa neuspješan zahtjev
ne zaglavi grupu; redoslijed prema `withGroupFallbackLock` je uvijek isti (grupa → OJ), pa nema kružnog čekanja.

Audit i dalje piše `group.updated` sa `before`/`after` **samo za promijenjena polja** — odbijeno gašenje ne piše
ništa, jer se ništa nije promijenilo.

### 2.3 Error ugovor

`409 FLAG_IN_USE`:

```json
{
  "code": "FLAG_IN_USE",
  "message": "The flag cannot be cleared while the group still carries active records of that kind or is the last group of that kind",
  "details": {
    "blockers": [{ "kind": "openProblems", "count": 2 }],
    "flag": "problem"
  },
  "requestId": "…"
}
```

> **Ispravka (W2.41).** `blockers` i `flag` su prvobitno bili na vrhu tijela; `formatErrorResponse` ih je na žici
> odbacio, pa ih je klijent dobijao kao prazan `details`. Sada su u `details`, isto kao kod organizacionih
> jedinica, i to tvrdi `map-groups-error.spec.ts` kroz `toStandardErrorResponse`.

Frontend: `FLAG_IN_USE → groups.errorFlagInUse` (bs/en). Bez toga bi 409 pao na `groups.errorDependencies` —
„brisanje je blokirano zavisnim zapisima“ — rečenicu koja imenuje **pogrešnu radnju** u dijalogu koji ne briše
ništa.

## 3. Šta ovaj paket ne tvrdi

- **Ne dira brisanje grupe.** `DELETE` već odbija sve žive reference (`openProblems`, `openChanges`, …), a
  brisanje nekorištene posljednje problem-grupe je svjesna radnja jednaka gašenju add-on-a; politika „posljednja
  grupa“ ovdje je vezana na **gašenje oznake**, kako acceptance i traži.
- **Ne mijenja `problems`/`changes` servise.** Oni i dalje provjeravaju oznaku pri upisu; ovaj paket čuva drugu
  stranu iste invarijante.
- **Preostali prozor:** putevi koji *stvaraju* problem ili promjenu ne uzimaju `group-flag` lock, pa između
  njihove provjere oznake i gašenja postoji uski prozor. Zatvaranje tog prozora je isti posao kao `BA-groups-07`
  (TOCTOU kod brisanja) i nije dio ovog paketa — ovdje se tvrdi da gašenje ne može proći pored **već postojećih**
  referenci.
- **Ne uvodi preview rutu.** Operater dobija 409 sa brojevima u tijelu; ekran prikazuje prevedenu poruku. Novi
  `GET` bi bio nova ruta i nova pokrivenost za korist koju ekran za sada ne koristi.

## 4. Acceptance (provjereno)

| Zahtjev iz nalaza | Dokaz |
| --- | --- |
| Gašenje uz aktivne reference → stabilan conflict | `group-flag-lifecycle.spec.ts` — `openProblems` 2 → 409, red nepromijenjen, audita nema |
| … sa impact countom | isti test: `details.blockers === [{ kind: 'openProblems', count: 2 }]` |
| Posljednja potrebna grupa → conflict | `lastProblemGroup` / `lastCabGroup` (count 1), i u `updateGroup` |
| Dozvoljeno kad reference nema i druga grupa postoji | „clears the problem flag and audits the change once the work has moved“ |
| Dvije istovremene izmjene ne mogu obje ugasiti oznaku | per-grupa lock; test tvrdi `pg_advisory_xact_lock` ključ `group-flag:<id>` |
| UI kaže tačan razlog | `map-groups-error.spec.ts` — `FLAG_IN_USE` ≠ `errorDependencies` |
| Kroz stvarni HTTP ugovor | `e2e/tests/30-problem-lifecycle.spec.ts` — PATCH `isProblemGroup:false` dok je problem `NEW` → 409 `FLAG_IN_USE`, `details.blockers` sadrži `openProblems` |

## 5. Dokazi lokalno

- `group-flag-lifecycle.spec.ts` **15** testova; `groups` **14 suite / 93 testa**.
- `groups|problems|changes|authorization|audit-log` **138 suite / 854 testa** zeleno.
- Frontend `src/lib/groups` **4 fajla / 12 testova**, `i18n:check` OK (4.755 statičkih ključeva, 90 prefiksa).
- Guardovi: `check-api-error-i18n` OK, `check-audit-policy-mocks` OK, `check-route-test-coverage` **142/350**
  (baseline **208**, bez promjene — `PATCH /groups/:id` je već pokriven uspjehom), E2E typecheck `tsc --noEmit`
  čist.
