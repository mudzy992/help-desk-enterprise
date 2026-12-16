# Runbook: integritet change loga (hash chain)

W3.72 (`BA-clog-08`). Od ove verzije `ChangeLog` je **append-only** i nosi hash
chain po tipu entiteta (`setting`, `ticket`, `routing_rule`, …). Ovaj runbook
razdvaja tri stvari koje se inače miješaju: prekid lanca, legitimno prepisivanje
(anonimizacija/retention) i redove koji su stariji od lanca i zato se ne mogu
dokazati.

## Simptom

- `verify` izlazi sa kodom **2** i ispisuje `✗ change log chain: PREKINUTA (…)`.
- U logu aplikacije: `CHANGELOG_APPEND_ONLY` (SQLSTATE `42501`) iz nekog toka koji
  prepisuje ili briše red — to znači da tok nije otvorio maintenance sesiju.
- U bazi: neočekivani redovi u `ChangeLogMaintenance` (neko je prepisivao historiju).

## Kako se provjerava

```sh
OPS_TARGET_ENVIRONMENT=production ./ops/run-cli.sh change-log-integrity verify
OPS_TARGET_ENVIRONMENT=production ./ops/run-cli.sh change-log-integrity verify --partition=ticket
OPS_TARGET_ENVIRONMENT=production ./ops/run-cli.sh change-log-integrity verify --checkpoint=latest --json
```

Izlaz (zdrav):

```
✓ change log chain: 128441 redova provjereno, 9 particija, 3021 legacy, 14 sealed
  setting: 4f0c…
  ticket: 9ab1…
```

- **legacy** — redovi upisani prije W3.72. Nemaju hash i ne dobijaju ga; broj je
  očekivan i ne raste poslije deploya.
- **sealed** — redovi čiji je sadržaj legitimno prepisan (anonimizacija,
  retention). Veza je provjerena, sadržaj nije.

`verify` čita stranicu po stranicu; na velikoj tabeli traje, ali ne učitava sve u
memoriju. Za periodičnu kontrolu (cron, jednom dnevno je dovoljno) koristi
`--json` i alarmiraj na exit code 2.

## Šta znače prekidi

| kod | značenje | šta prvo provjeriti |
| --- | --- | --- |
| `HASH_MISMATCH` | sadržaj reda više ne daje hash koji red nosi | ko je i kada pisao u `ChangeLog` van aplikacije (`ChangeLogMaintenance`), da li je neki tok menjao `reason`/`diff` bez sesije |
| `LINK_MISMATCH` | red ne pokazuje na trenutnu glavu particije | da li je red obrisan ili umetnut (u `ChangeLogMaintenance` stoji `DELETE`, ako je išao kroz sesiju) |
| `LEGACY_AFTER_CHAIN` | red bez hasha se pojavio poslije redova sa hashom | da li je neko vratio staru kopiju reda ili mijenjao `createdAt` |

Ako je prekid posljedica **legitimnog** prepisivanja koje nije prošlo kroz sesiju,
to je bug u tom toku — popravi tok (helper `enterChangeLogMaintenance` /
`deleteChangeLogRows`), ne podatke. **Nikad ne „popravljaj" hash ručno**: hash je
jedini dokaz da se nešto pomjerilo, a prepisivanje bi ga uništilo.

## Checkpoint (poslije arhive ili retention brisanja)

Ako retention ili arhiva ukloni starije redove, verifikacija od genesis-a bi
prijavila `LINK_MISMATCH` na prvom preostalom redu. Prije (ili poslije) takvog
zahvata objavi checkpoint:

```sh
# 1) Preview is read-only and prints the target-bound confirmation phrase.
OPS_TARGET_ENVIRONMENT=production ./ops/run-cli.sh change-log-integrity checkpoint --note="prije arhive 2027-01"
# 2) Publish only after review; require operator and exact confirmation from the preview.
OPS_TARGET_ENVIRONMENT=production ./ops/run-cli.sh change-log-integrity checkpoint \
  --note="prije arhive 2027-01" --apply --allow-production \
  --reason "checkpoint prije arhive 2027-01" --operator admin@example.invalid \
  --confirm "change-log-integrity@production:<12-hex-target-fingerprint>"
OPS_TARGET_ENVIRONMENT=production ./ops/run-cli.sh change-log-integrity verify --checkpoint=latest
```

Checkpoint pamti glavu **i granični red** po particiji, pa verifikacija zna koji su
redovi već pokriveni. Checkpoint se ne može mijenjati (append-only), a njegov
`headsDigest` je otisak mape glava.

## Maintenance sesija (anonimizacija, retention, testovi)

Append-only se obilazi samo imenovanom sesijom, transakciono lokalno:

```sql
SELECT set_config('app.change_log_maintenance', 'on', true),
       set_config('app.change_log_maintenance_reason', 'anonymization: change log mentions', true);
```

- Prazan razlog je odbijen isto kao odsutan prekidač.
- Svaki dozvoljeni `UPDATE`/`DELETE`/`TRUNCATE` upisuje red u
  `ChangeLogMaintenance` (operacija, broj redova, DB korisnik, razlog, vrijeme);
  prepisivanje nikad nije tiho.
- Prepisan red dobija `sealedAt` i ostaje u lancu kao `sealed`.
- `TRUNCATE` bilježi `rowsAffected = -1` (broj nije prijavljen), a ne nulu.

E2E cleanup (`ops/sql/cleanup-e2e-data.sql`) otvara istu sesiju sa razlogom
`e2e cleanup`.

## Akter u redu (W3.73)

Red pamti aktera **onako kako je bio u trenutku promjene**:

| polje | značenje |
| --- | --- |
| `actorType` | `system` (nema ljudskog aktera) ili `user`; `NULL` = red je stariji od snapshota |
| `actorSubject` | stabilni id aktera; preživljava brisanje naloga |
| `actorLabel` | ime u trenutku upisa; `[erased]` poslije anonimizacije |

- **Rename naloga ne mijenja historiju.** Ako korisnik kaže „piše da sam ja mijenjao, ali ime je staro" — tako i treba: red tvrdi ime od dana promjene.
- **Obrisan nalog:** `actorUserId` je `NULL` (FK), ali `actorSubject` i `actorLabel` ostaju; API vraća `actorDeleted: true`.
- **`[erased]`:** anonimizacija je uklonila ime (lični podatak), a `actorSubject` je zadržan radi odgovornosti. Ne „popravljajte" to ručno.
- **`actorType: null`:** red je stariji od W3.73; prikaz koristi živo ime jer drugog nema. Ne upisujte snapshot rukom — to bi bila tvrdnja o danu promjene koju ne možete potkrijepiti.

## Ograničenja koja treba znati pri incidentu

1. Lanac je **po tipu entiteta** — ne tvrdi globalni redoslijed između domena.
2. Checkpoint **nije potpisan**: brani od pogrešne početne tačke, ne od napadača
   koji može prepisati cijelu bazu. Za potpisani dokaz koristi audit log
   (`AuditLog` + `audit-chain-anchor`).
3. Maintenance sesija je dozvola unutar istog DB credentiala — sprječava tiho
   prepisivanje i ostavlja trag, ne sprječava vlasnika credentiala. Privilege
   separation je zaseban posao.
