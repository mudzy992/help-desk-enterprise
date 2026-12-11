# W3.83 — `BA-clog-19`: redoslijed koji može imati izjednačenje nije redoslijed

**Datum:** 2026-10-29
**Nalaz:** [`BA-clog-19`](../audits/43-change-log.md#11-read-api-helper) (Read ordering nema ID tie-break za jednake `createdAt` vrijednosti, P3)
**Veze:** [`W3.74`](442-w374-ba-clog-10-bounded-history-reads.md) (stranica i cursor), [`W3.76`](444-w376-ba-clog-12-change-log-retention.md) (retention scan i purge), [`W3.78`](446-w378-ba-clog-14-change-log-correlation.md) (`sequence` kao totalni red), [`W3.72`](440-w372-ba-clog-08-append-only-chain.md) (checkpoint)
**Migracija:** **nema** — mijenja se upit, ne šema; nijedan hash se ne preračunava.

## 1. Defekt

`createdAt` **nije** jedinstven. Dva reda mogu pasti u istu milisekundu: batch upis, dvije particije zapisane u jednoj transakciji, import, ili dva checkpointa objavljena istog trena. `ORDER BY "createdAt"` tada ne kaže koji je prvi — kaže **baza**, i to po pravilima koja nisu dio podataka: plan izvršenja, redoslijed nakon `VACUUM`-a, replika, paralelizam. Upit koji vraća „isto" može vratiti drugi red.

Posljedice su konkretne, ne akademske:

- **cursor stranica** može preskočiti red ili ga prikazati dvaput (granica stranice padne tačno na izjednačenje);
- **„najnoviji checkpoint"** može biti dva različita checkpointa u dva procesa — a purge je dozvoljen **samo** za redove koje checkpoint pokriva (`isCoveredByCheckpoint`), pa odluka o brisanju zavisi od toga koji je proces pitao;
- **verifikator** koji hoda lanac mora imati isti red kao rekorder, inače prijavljuje `LINK_MISMATCH` za ispravan lanac.

`W3.74` je taj tie-break uveo za stranicu, `W3.78` je dodao `sequence` za lanac — i onda je pravilo **rukom prepisano na šest mjesta**. Kopije se razilaze, i jedna se već razišla:

```ts
// change-log-retention.ts — purge: "najnoviji checkpoint"
orderBy: { createdAt: 'desc' },
// cli/change-log-integrity.ts — ista komanda, isto pitanje
orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
```

Dva odgovora na jedno pitanje. Zato ovaj paket nije „dodaj `id` u još jedan upit" — nego „neka pravilo ima jedno mjesto".

## 2. Rješenje

### 2.1 Jedno mjesto za redoslijed

`change-log-order.ts` (nov) imenuje svaki red koji change log koristi:

| funkcija | red | ko je koristi |
| --- | --- | --- |
| `changeLogNewestFirst()` | `createdAt desc, id desc` | stranica (`list-change-logs`), glava lanca (`append-change-log-chain-entry`) |
| `changeLogOldestFirst()` | `createdAt asc, id asc` | retention scan (`listChangeLogsDueForRetention`) |
| `changeLogChainOrder()` | `chainPartition asc, createdAt asc, id asc` | verifikator dump, `trace` po particiji |
| `changeLogSequenceOrder()` | `sequence asc, createdAt asc, id asc` | `trace` po korelaciji |
| `latestCheckpointOrder()` | = `changeLogNewestFirst()` | purge **i** CLI — jedan odgovor na „najnoviji checkpoint" |

Svaka funkcija vraća **novi** niz, pa pozivalac ne može mutirati pravilo koje dijele svi ostali (i to je testirano).
`id` je UUID: red koji daje nije hronološki, ali je **totalan i stabilan** — a to je sve što tie-break mora biti.

### 2.2 Sve kopije zamijenjene pozivom

| fajl | prije | poslije |
| --- | --- | --- |
| `modules/change-log/list-change-logs.ts` | inline `[{createdAt:'desc'},{id:'desc'}]` | `changeLogNewestFirst()` |
| `modules/change-log/append-change-log-chain-entry.ts` | isto | `changeLogNewestFirst()` |
| `modules/change-log/change-log-retention.ts` (scan) | inline asc par | `changeLogOldestFirst()` |
| `modules/change-log/change-log-retention.ts` (purge) | `{ createdAt: 'desc' }` — **bez tie-breaka** | `latestCheckpointOrder()` |
| `cli/change-log-integrity.ts` (checkpoint) | inline desc par | `latestCheckpointOrder()` |
| `cli/change-log-integrity.ts` (chain ×2) | inline trojka | `changeLogChainOrder()` |
| `cli/change-log-integrity.ts` (`trace`) | inline sekvenca | `changeLogSequenceOrder()` |

### 2.3 Zašto ne `sequence` kao red čitanja

`sequence` (`W3.78`) je totalni red **lanca** i on je već tamo gdje treba: u verifikatoru i u `trace`. Za čitanje nije dovoljan jer stariji redovi imaju `sequence = NULL` (kolona je dodata bez backfill-a), a `NULL` u `ORDER BY` nije mjesto u redu nego odsustvo vrijednosti. Zato read API ostaje na `(createdAt, id)` — paru koji postoji za svaki red — a `sequence` ostaje treća, preciznija osa tamo gdje je dostupan.

## 3. Dokaz

**Test-first.** Guard je napisan prije popravke i pao je tačno na mjestu koje je opisano u §1:

```
✕ pairs every createdAt order with an id tie-break
  + "change-log-retention.ts: orderBy { createdAt: 'desc' }"
```

Poslije popravke: prolazi. Guard je zatim pojačan — pošto call sites više ne pišu `createdAt` inline, „nema prekršaja" može značiti i „guard ništa ne vidi", pa sada provjerava i **da red dolazi iz helpera**:

- `change-log-order.spec.ts` (nov) **6** — tačan oblik svakog reda, `latestCheckpointOrder()` = `changeLogNewestFirst()`, i da svaki poziv vraća novi niz;
- `change-log-order.guard.spec.ts` (nov) **4** — (a) nijedan modul ni CLI ne piše `createdAt`/`sequence`/`chainPartition` inline u `orderBy`; (b) svaki vremenski red u helperu završava sa `id` (≥ 4 takva reda); (c) postoji ≥ 8 call sites i purge i CLI koriste `latestCheckpointOrder()`; (d) sam parser se testira (jedan ključ i lista), da guard ne može proći zato što ništa ne parsira;
- `change-log-retention.spec.ts` **17 → 18** — purge hvata `orderBy` upita za checkpoint i tvrdi da je jednak `[{createdAt:'desc'},{id:'desc'}]` **i** `latestCheckpointOrder()`.

**Puni backend suite** (tri prolaza po putanji, `--maxWorkers=1`): **62 / 442 / 663 suita** (388 / 2907 / 4233 testa), **0 padova**.
Modul `change-log`: **39 suita / 360 testova**; `src/cli`: **10 / 71**.

## 4. Deploy i ponašanje

- **Bez migracije, bez re-hasha, bez promjene API-ja:** mijenja se samo `ORDER BY` u dva upita i mjesto gdje pravilo živi.
- **Kompatibilnost:** gdje `createdAt` nije izjednačen — a to je praktično svaki red — rezultat je identičan. Mijenja se **samo** slučaj koji je do sada bio nedeterministički.
- **Purge:** sada bira isti checkpoint kao `change-log-integrity.js checkpoint`, pa „objavljen checkpoint" i „checkpoint koji purge koristi" ne mogu biti dva različita objekta. Fail-closed ponašanje ostaje: ako checkpoint ne pokriva red, purge odbija (`CHANGE_LOG_PURGE_CHECKPOINT_REQUIRED`/nepokriven red).
- **Cijena:** nula novih upita; poziv funkcije po upitu.

## 5. Svjesno van opsega

- **`id` kao UUID nije hronološki red** — namjerno: tie-break treba stabilnost, ne značenje vremena. Monotoni ID bi bio nova kolona i migracija.
- **Particionisanje tabele** i **backfill `sequence`** ostaju zaseban posao; ovaj paket ne dira ni jedno.
- **`orderBy` van change loga** (npr. `TicketTimeLog`, audit log) ima svoje nalaze i svoje čitače; guard gleda samo `change-log` modul i `change-log-integrity` CLI, i to piše u svom imenu.

## 6. Verifikacija

```
npx jest src/modules/change-log/change-log-order.spec.ts --maxWorkers=1          # 6/6
npx jest src/modules/change-log/change-log-order.guard.spec.ts --maxWorkers=1    # 4/4
npx jest src/modules/change-log/change-log-retention.spec.ts --maxWorkers=1      # 18/18
npx jest src/modules/change-log --maxWorkers=1                                   # 360 prošlo (39 suita)
npx jest src/modules/change-log src/cli --maxWorkers=1                           # 431 prošlo
NODE_OPTIONS=--max-old-space-size=4096 npx tsc -b
NODE_OPTIONS=--max-old-space-size=4096 npx eslint src/modules/change-log src/cli
NODE_OPTIONS=--max-old-space-size=3072 npx nest build
npm run wiring:check && npm run db:validate && npm run db:migration-policy:check
node scripts/check-backend-findings.mjs && node scripts/check-docs-content.mjs
```

Rezultati ovog paketa: `tsc -b` čist (samo pre-existing `TS2835` šum u spec fajlovima), `eslint` nad izmijenjenim direktorijima **0 grešaka / 0 upozorenja**, `nest build` prolazi, `db:validate` OK, `db:migration-policy:check` (**152** migracije, bez nove), `wiring:check` (**99** controllera / **641** ruta), `audit:traceability` **698/698** (456 zatvoreno / 242 otvoreno), `check-docs-content` OK; frontend nije mijenjan (isti kod, **495 / 2033** iz prethodnog paketa).
