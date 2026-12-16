# W3.72 — `BA-clog-08`: change log koji se ne može tiho prepisati

**Datum:** 2026-12-07
**Nalaz:** [`BA-clog-08`](../audits/43-change-log.md#9-tamper-evidence-i-append-only-zaštita) (nema append-only DB zaštite, hash chain/checkpoint ni integrity verifier, P2)
**Veze:** [`W3.16`](413-w316-ba-clog-05-change-log-transaction.md) (red se piše u transakciji koja izvršava promjenu), [`W3.20`](417-w320-ba-clog-04-central-redaction.md) (redakcija prije upisa), [`W3.71`](439-w371-ba-clog-07-array-semantics.md) (diff je vrijednost, ne niz pozicija), audit log (`AuditLog` ima isti obrazac: `previousHash`/`hash` + signed anchor)
**Migracija:** `20271221100000_w372_change_log_chain` — **add-only**, čeka apply prije nego što se nasloni na nju.

## 1. Defekt: historija koju niko ne može provjeriti

`ChangeLog` je bio obična tabela. Nije imao hash chain, previous hash, checkpoint, verifier niti ikakvu DB zaštitu — Prisma schema ne sprečava `UPDATE`/`DELETE`. Aplikacija nije imala javni update/delete API, ali to nije garancija: kompromitovan app credential ili bug mogao je retroaktivno prepisati historiju i **ništa to ne bi primijetilo**. Red je bio dokaz samo dok ga niko nije dirao.

Uz to, nije postojao monotoni redoslijed: `createdAt` može biti isti za više redova, pa „koji je prvi" nije bilo deterministički odgovorivo.

## 2. Rješenje u tri sloja

| sloj | mehanizam | šta tvrdi |
| --- | --- | --- |
| **lanac** | `previousHash` + `hash` po particiji (`entityType`) | svaki red je nastao poslije prethodnog i njegov sadržaj nije mijenjan |
| **append-only** | DB trigger na `UPDATE`/`DELETE`/`TRUNCATE` | historija se ne mijenja bez **imenovane** maintenance sesije |
| **zapis o prepisivanju** | trigger upisuje `ChangeLogMaintenance` | svaki dozvoljeni rewrite je zabilježen (operacija, broj redova, korisnik, razlog) |

### 2.1 Šta hash pokriva

Envelope (v1) je fiksni JSON sa fiksnim redom ključeva:

| polje | zašto |
| --- | --- |
| `prev` | veza sa prethodnim redom particije (genesis = 64 nule) |
| `id`, `at` | identitet i vrijeme — bez toga bi se red mogao zamijeniti drugim |
| `partition` | red pripada jednoj particiji i ne može „preći" u drugu |
| `entityType`, `entityId`, `reason`, `actorUserId` | subjekt i autor promjene |
| `diff` | **SHA-256 kanonizovanog diffa**, ne diff sam — envelope ostaje mali i ne zavisi od redoslijeda ključeva |

Graditelj envelope (`buildChangeLogHashPayload`) je jedan: verifier ga ponovo poziva nad pročitanim redom. Dva graditelja bi se razišla, jedan ne može.

### 2.2 Particija po tipu entiteta, ne globalni lanac

Globalni lanac bi serijalizovao **svaki** write u proizvodu iza jednog advisory locka, a change-log redovi se pišu unutar poslovnih transakcija (ticket, settings, routing, SLA) — lock bi se držao koliko i najsporija od njih. Particija po `entityType` zadržava garanciju tamo gdje čitač ionako poredi redove i pušta domene da se ne blokiraju međusobno. Cijena je zapisana: lanac **ne** tvrdi globalni redoslijed između domena.

Dvije zaštite su obavezne da particija ne bi imala fork:

1. `pg_advisory_xact_lock(872001, hash(partition))` **prije** čitanja glave — lock traje do commita, pa ga transakcija koja piše red i drži;
2. `createdAt` novog reda je `max(now, head.createdAt + 1ms)` — dva reda u istoj milisekundi ne bi ostavila verifieru da nagađa redoslijed.

## 3. Append-only: vrata imaju ime i knjigu

`BEFORE UPDATE OR DELETE` trigger odbija statement sa `42501` i kodom `CHANGELOG_APPEND_ONLY`; `BEFORE TRUNCATE` isto. Dozvola postoji samo kroz **imenovanu** sesiju:

```sql
SELECT set_config('app.change_log_maintenance', 'on', true),
       set_config('app.change_log_maintenance_reason', 'anonymization: change log mentions', true);
```

- **Prazan razlog je odbijen** isto kao odsutan prekidač — bezimeni rewrite je upravo ono o čemu nalaz govori.
- `true` = transakciono lokalno: dozvola umire sa transakcijom i ne može se preliti na sljedeći zahtjev koji uzme istu pooled konekciju.
- Svaki dozvoljeni statement upisuje red u `ChangeLogMaintenance` (operacija, **broj redova**, razlog, DB korisnik, vrijeme). Broj redova se broji transakciono-lokalnim brojačem u row triggeru, jer `ROW_COUNT` unutar statement triggera nije pouzdan. `TRUNCATE` ne prijavljuje broj — tamo stoji `-1`, a ne nula koja bi se čitala kao „ništa se nije dogodilo".
- `ChangeLogMaintenance` je i sam append-only (UPDATE/DELETE nemogući, TRUNCATE traži istu sesiju) — evidencija o prepisivanju koja se može prepisati ne evidentira ništa.
- `ChangeLogCheckpoint` je takođe append-only: checkpoint je objavljena početna tačka i ne smije se pomicati.

### 3.1 Zašto je dozvola uopšte potrebna

Tri proizvodne funkcionalnosti **legitimno** prepisuju redove: anonimizacija (subjekt je izbrisan, pa tekst koji ga imenuje ide s njim) i tri retention izvršioca (vrijednost je nadživjela svoju politiku). Bez vrata bi ove funkcije prestale da rade; sa vratima bez imena i knjige, zaštita bi bila fikcija. Zato:

- `enterChangeLogMaintenance` / `withChangeLogMaintenance` — jedini način da se sesija otvori (anonimizacija, retention);
- `deleteChangeLogRows` — jedini način da se redovi obrišu (testovi, e2e cleanup, buduća retention);
- `ops/sql/cleanup-e2e-data.sql` otvara istu sesiju eksplicitno.

**Ograničenje, zapisano:** ovo je zaštita od slučajnog/bugovitog prepisivanja i od tihe izmjene, ne od napadača koji ima puni DB credential — on može i sam otvoriti sesiju (ali je onda u `ChangeLogMaintenance`). Za dokaz protiv takvog napadača treba privilege separation van aplikacije (odvojen role za maintenance) ili signed anchor kao u audit logu; to je zaseban posao i nije dio ovog paketa.

### 3.2 `sealedAt`: red čiji sadržaj je legitimno promijenjen

Kad maintenance sesija prepiše red (anonimizacija, retention), sadržaj koji je proizveo hash više ne postoji. Trigger tada sam postavlja `sealedAt` (i nikad ga ne skida). Verifier za takav red provjerava **vezu** i broji ga kao `sealed`, a sadržaj ne tvrdi — jer tvrdnja bi bila neistinita u obje varijante: „sadržaj je kakav je bio" (nije) ili „neko je dirao red" (jeste, i to je zapisano).

## 4. Checkpoint: „počisti po politici" ≠ „neko je obrisao"

Verifikacija kreće od početka lanca. Kad retention ili arhiva ukloni starije redove, „lanac ne počinje genesis digestom" bilo bi prijavljeno kao tampering za svaku instalaciju koja je ikad počistila — lažni alarm je način na koji se pravi alarm počne ignorisati.

Checkpoint zato objavljuje, **po particiji**, glavu i **red na koji se ta glava odnosi** (`throughCreatedAt`, `throughId`). Sama glava nije dovoljna: ona kaže odakle se nastavlja, ali ne i koji su redovi već pokriveni, pa bi čitač verificirao prefiks protiv početka kojem ne pripada i izmislio prekid na prvom redu. `headsDigest` je SHA-256 kanonske mape glava (sortirane particije), pa dva checkpointa nad istim glavama daju isti otisak.

## 5. Verifier

`verifyChangeLogChain` (čista funkcija) pita tri stvari o svakom redu, u redoslijedu lanca:

1. **`LINK_MISMATCH`** — `previousHash` nije trenutna glava particije (red je umetnut, obrisan ili pomjeren);
2. **`HASH_MISMATCH`** — sadržaj reda više ne daje hash koji red nosi;
3. **`LEGACY_AFTER_CHAIN`** — red bez hashа (`hashVersion = 0`) pojavljuje se **poslije** redova sa hashom, tj. redoslijed je editovan.

Prvi prekid zaustavlja verifikaciju i imenuje red, particiju i poziciju. Redovi napisani prije ovog paketa nemaju hash i **ne dobijaju ga naknadno** — računanje hasha iz vrijednosti koje danas drže bilo bi proizvođenje dokaza. Oni se broje kao `legacy`.

`src/cli/change-log-integrity.ts` je posao za operatera i cron:

```bash
OPS_TARGET_ENVIRONMENT=staging ./ops/run-cli.sh change-log-integrity verify [--partition=<p>] [--checkpoint=<id>|latest] [--json]
OPS_TARGET_ENVIRONMENT=staging ./ops/run-cli.sh change-log-integrity checkpoint [--note="prije arhive"]
```

- `verify` čita **stranicu po stranicu** (cursor po `(chainPartition, createdAt, id)`) i verifikuje svaku stranicu protiv glava koje je prethodna proizvela — učitavanje cijelog change loga u memoriju radi pitanja „je li ispravan" bilo bi drugi incident.
- Exit kodovi: **0** ispravan, **2** prekid, **1** komanda nije mogla da se izvrši.
- `checkpoint` bez `--apply` je samo plan; objava glava i otiska traži `--apply --reason "…" --operator <admin> --confirm "change-log-integrity@staging:<target-fingerprint>"`. `verify --checkpoint=latest` nastavlja od objavljenog checkpointa.

## 6. Površina

- **Schema** (`prisma/schema/catalog.prisma`): `ChangeLog` + `hashVersion`, `chainPartition`, `previousHash`, `hash`, `sealedAt`, indeks `ChangeLog_chain_partition_idx`; novi modeli `ChangeLogMaintenance`, `ChangeLogCheckpoint`.
- **Migracija** `20271221100000_w372_change_log_chain`: add-only kolone, tabela i indeksa, četiri trigger funkcije i četiri triggera, komentari. Sentinel `expectedSchemaMigration` u `database-runtime-contract.ts` podignut; `ops/migrations/destructive-approvals.json` dobio unos (migracija **ne** briše podatke — `TRUNCATE` se pojavljuje kao ime trigger događaja u zaštiti).
- **Modul** (`src/modules/change-log`): `compute-change-log-hash.ts`, `append-change-log-chain-entry.ts`, `verify-change-log-chain.ts`, `change-log-checkpoint.ts`, `enter-change-log-maintenance.ts`, `delete-change-log-rows.ts`; `record-change-log.ts` sada piše link; `ChangeLogPrismaClient` dobio `findFirst`/`$executeRaw`.
- **Potrošači**: anonimizacija (`anonymization-executor`, `scrub-change-mentions`, `scrub-knowledge-mentions`) i tri retention izvršioca otvaraju sesiju umjesto da pišu „kao i obično"; `ops/sql/cleanup-e2e-data.sql` isto. In-memory dublovi (`tickets`, `settings`, `routing`, `sla`, `service-catalog`, `knowledge-base`, `install` i desetak specova) dobili `findFirst`/`$executeRaw`, sa komentarom da dubl nema lanac i da se lanac dokazuje vlastitim specom i PostgreSQL integracijom.
- **API**: nepromijenjen. Nijedan endpoint ne čita nove kolone implicitno (`select` u `list-change-logs` je eksplicitan), pa odgovori ostaju isti; lanac je unutrašnja garancija, ne novo polje.

## 7. Dokaz

- **`compute-change-log-hash.spec.ts` (7):** stabilnost, devet polja od kojih svako mijenja hash, `null` vs prazan actor, fiksni redoslijed ključeva envelope, digest nezavisan od redoslijeda ključeva diffa i zavisan od vrijednosti.
- **`append-change-log-chain-entry.spec.ts` (7):** genesis za prvi red, link na pročitanu glavu, `+1ms` monotoni `createdAt`, kasniji sat se ne klampuje, lock prije čitanja glave, particija po tipu entiteta, različit identitet dva uzastopna reda.
- **`verify-change-log-chain.spec.ts` (12):** ispravan lanac i njegova glava, redoslijed čitanja ne mijenja odgovor, `HASH_MISMATCH`, `LINK_MISMATCH` (obrisan red), dvije particije bez unakrsnog poređenja, legacy prefiks se broji a ne tvrdi, `LEGACY_AFTER_CHAIN`, nastavak od checkpointa, pogrešna glava checkpointa je prekid, sealed red (veza da, sadržaj ne), sealed legacy red.
- **`change-log-checkpoint.spec.ts` (11):** otisak nezavisan od reda ključeva, zavisan od granice, sortirane glave, izostavljen note, čitanje zapisa, odbijanje neispravnog hasha/timestampa/id-a i ne-mape, `checkpointStartHeads`, pokrivenost po timestampu pa po id-u, nepoznata particija nije pokrivena.
- **`record-change-log.chain.spec.ts` (4):** link i particija se persistiraju, drugi red se veže na prvi uz strogo rastući `createdAt`, **hash opisuje redaktovan red** (verifier koji čita pohranjeni red se slaže), odbijen red ne troši link.
- **`enter-change-log-maintenance.spec.ts` (5):** prazan razlog odbijen, oba set_config-a transakciono lokalna, trim razloga, `deleteChangeLogRows` otvara vlastitu transakciju na root klijentu, a tuđu koristi kad je već u transakciji.
- **`change-log-integrity.spec.ts` (7):** verifikacija kroz više stranica, prekid na prvom redu, filter po particiji, nastavak od checkpointa, `LEGACY_AFTER_CHAIN`, objava checkpointa sa glavom svake particije, čitljiv ispis prekida.
- **`change-log-append-only.integration.spec.ts` (7, PostgreSQL):** upisani redovi verifikuju i drugi se veže na prvi; `UPDATE`/`DELETE`/`TRUNCATE` odbijeni; imenovana sesija dozvoljava rewrite, red je `sealed`, a `ChangeLogMaintenance` ima `UPDATE`/`1`; ledger se ne može prepisati; `deleteChangeLogRows` briše u sesiji.
- **Lokalno:** `change-log` **21 suita / 169 testova**; pun backend `1132 suite / 7600 testova` (uz `.integration.spec.ts` preskočene bez baze); `npx nest build` i `eslint` na izmijenjenim fajlovima čisti; `check-migration-policy` (144 migracije, approval hash validan) i `check-docs-content` zeleni.

## 8. Ograničenja (zapisana, ne prećutana)

1. **Historija prije paketa je neprovjerljiva** (`hashVersion = 0`) i takva ostaje. Backfill bi izmišljao dokaz iz trenutnih vrijednosti.
2. **Lanac je po tipu entiteta**, ne globalni: ne tvrdi redoslijed između domena. Globalni lanac bi serijalizovao sve write tokove iza jednog locka.
3. **Checkpoint nije potpisan.** Štiti čitača od pogrešne početne tačke; ne štiti od napadača koji može prepisati cijelu bazu. Potpisani anchor ostaje u audit logu (`audit-chain-anchor.ts`).
4. **Maintenance sesija je dozvola unutar istog DB credentiala.** Ona sprječava tiho prepisivanje i ostavlja trag; ne sprječava vlasnika tog credentiala. Prava privilege separation (odvojen role) je zaseban paket.
5. **Retention (`BA-clog-12`, `W3.76`) mora koristiti isti helper** kad bude trajno brisao redove; do tada `deleteChangeLogRows` je i njen ulaz.
6. **Diff digest pokriva redaktovan diff.** Redakcija se izvršava prije upisa (`W3.20`), pa je to jedini sadržaj koji red ikad ima — i upravo zato verifier nad pohranjenim redom prolazi.
