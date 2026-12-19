# W1.9 — `BA-xcut-14`: hronološka disciplina migration timestampa

**Datum:** 2026-10-29
**Val:** 1 (production safety perimeter), Faza 4
**Nalaz:** `BA-xcut-14` (P2) — „Budući migration timestampi do 2027-10 ruše pouzdanu chronology disciplinu"
**Prethodnik:** `W1.8` ([`481`](481-w18-ba-xcut-13-migration-lifecycle.md)) — isti paket-grana: migracije kao ugovor, ne kao navika.

## 1. Zašto je prefiks ugovor, a ne datum

Prisma redoslijed migracija izvodi iz **imena direktorija, leksikografski**, i upisuje ga u `_prisma_migrations`. Iz toga slijedi sve ostalo:

- readiness pinuje **jedno ime** (`expectedSchemaMigration` u `database-runtime-contract.ts`) i traži da je primijenjeno;
- release migrator izvršava migracije u tom redu, jedan vlasnik, pod advisory lockom;
- svako kasnije čitanje „šta je došlo poslije čega" (rollback plan, replay u CI-ju, audit) naslanja se na isti red.

Ako prefiks više ne odgovara vremenu nastanka, taj red prestaje da bude **istorija** i postaje **slučajan**. To je nalaz.

## 2. Šta korpus stvarno pokazuje (2026-10-29)

Audit (2026-10-24) kaže „više migracija ima datume mjesecima u budućnosti, sve do 2027-10". Mjerenje je gore:

| | |
|---|---|
| Ukupno migracija | **154** |
| Sa datumom u budućnosti | **105** (68 %) |
| Najdalji prefiks | **`20280117120000`** (+445 dana) |
| Nevažeće vrijeme | **2** — `20271130240000` i `20271130250000` (24:00 i 25:00 ne postoje) |
| Duplikat prefiksa | **2 para** — `20260910200000`, `20260911210000` |
| Migracija koja sortira **prije** sentinela | **153 od 154** |

**Posljedica koja ovo čini P2:** migracija napisana **danas** mora dobiti prefiks `> 20280117120000` da bi bila zadnja — a to je ponovo budući datum. Alternativa je prefiks `≤ danas`, koji je **manji** od 153 postojeće migracije: nova migracija se izvršava **prije** njih, a readiness sentinel (koji pokazuje na `20280117120000`) je i dalje zadovoljen. Na bazi koja je već na zadnjoj migraciji to znači: aplikacija se diže, a nova migracija je tiha — nije ni primijenjena ni primijećena.

## 3. Zašto se prefiksi ne prepravljaju

Preimenovanje migracije koja je **primijenjena** nije čišćenje — to je bug:

- `_prisma_migrations` na svakoj postojećoj bazi pamti staro ime; Prisma bi novi direktorij vidio kao **neizvršenu migraciju** i pokušao je ponovo izvršiti (na već izmijenjenoj šemi);
- svaki audit zapis, runbook i CI replay koji imenuje migraciju prestaje da važi;
- `destructive-approvals.json` i `lifecycle-exceptions.json` (W1.8) vezuju SHA-256 za tačan sadržaj; preimenovanje mijenja identitet, ne sadržaj.

Zato gate **zamrzava istoriju** i **ograničava budućnost**, umjesto da glumi da se prošlost može urediti.

## 4. Implementacija

`backend/scripts/migration-timestamps.mjs` (čist modul + CLI):

- **`parseMigrationPrefix`** — 14 cifara mora biti **stvarni** datum (`20260231` pada) i **stvarno** vrijeme (`24:00:00` pada); razlikuje „nije 14 cifara" od „jeste 14 cifara ali nije trenutak", jer drugo prolazi svaku leksičku provjeru;
- **`prismaOrder`** — leksikografski red, isti onaj koji Prisma koristi;
- **`validateMigrationTimestamps`** — problemi: `malformed`, `invalidDate`/`invalidTime`, `duplicatePrefix` (po imenu), `prefixChanged`, `newMigrationInFuture`, `futureCountGrew`, `orderDrift`, `baselineStale`;
- **baseline je ključan po opisu migracije** (dio poslije 14 cifara), ne po punom imenu — inače bi „neko je promijenio prefiks primijenjene migracije" izgledalo kao jedna migracija koja je nestala i druga koja se pojavila.

`ops/migrations/timeline-baseline.json` — zamrznuto stanje:

- `prefixes`: 154 unosa (opis → prefiks): postojeći prefiks se **ne može promijeniti**;
- `futureDated`: **105**, sa imenima — broj budućih ne smije **porasti**, a nova migracija ne smije biti buduća;
- `accepted`: **4 istorijska defekta**, svaki po **imenu i kodu** i sa razlogom (dva `25:00`/`24:00` vremena, dva duplikata prefiksa). Prihvatanje je po kodu: novi duplikat sa istim imenom ne prolazi.

`ops/migrations/order.json` — tačan release redoslijed (154 imena), pa je svaki reorder **vidljiv u diffu**, a drift gate pada.

## 5. CI

```yaml
- name: Enforce migration chronology discipline
  run: npm run db:migration-timeline:check && npm run db:migration-timeline:test
```

u jobu `Backend PostgreSQL + Redis integration`, odmah poslije W1.8 lifecycle koraka. YAML validiran (`yaml.safe_load`), `run:` provjeren `bash -n`, workflow-YAML guard 16/16.

## 6. Dokaz

```
✓ migration timeline: 154 migracija, 100 još budućih od 105 zamrznutih baseline-om
  (4 prihvaćenih istorijskih defekata), 0 novih budućih, 0 duplikata prefiksa;
  sljedeći prefiks mora biti > 20280117120000 i ≤ danas
migration-timestamps.test.mjs: 11/11
```

Testovi, na stvarnom korpusu gdje je to ikako moguće:

- `20260231`, `20261301`, `20271130240000`, `20271130250000` padaju; `20260101120000` prolazi;
- nova buduća migracija pada, zamrznuti dug prolazi;
- promjena prefiksa postojeće migracije pada **po imenu i po starom prefiksu**;
- duplikat prefiksa pada, a baseline ga može prihvatiti **samo sa tačnim kodom**;
- redoslijed na disku mora biti jednak `order.json`;
- **negativni dokaz na korpusu**: dodata buduća migracija, dodati duplikat prefiksa i dodato `25:00` vrijeme — sva tri padaju;
- **veza sa sentinelom**: `expectedSchemaMigration` mora biti **zadnja** migracija po Prisma redoslijedu (danas jeste, 153 sortiraju prije nje) — to je razlog zašto je nalaz P2.

## 7. Šta ostaje

- **Dug se ne smanjuje sam**: 105 budućih prefiksa ostaje zamrznuto. Smanjuje se samo tako što nove migracije više nisu buduće — gate to sada čini nemogućim.
- Prihvaćena 4 defekta ostaju dok se ne odluči namjerna, koordinisana sanacija (npr. jednokratni baseline squash sa eksplicitnim approvalom). To nije posao jednog paketa i ne smije se raditi usput.
- `scripts/check-client-neutral.mjs` i `perf-smoke.yml` imenuju migration direktorije po imenu; gate ne provjerava te reference. Ako se ikada bude radio rename, to je mjesto gdje treba pogledati — danas je namjerno izvan dosega jer rename nije dozvoljen.

## 8. Nezavisna post-review provjera — 2026-12-19

Ponovna provjera je našla dvije rupe u zatvorenom gateu:

1. **Nov timestamp „danas” mogao je zaobići historijski maksimum.** Reprodukcija sa zamrznutim prefiksima `20260101090000` i `20280117120000` te novim `20261029090000_new_written_today` vratila je `problems: []` kada je `order.json` ažuriran tom sortirajućom listom. Nova migracija nije bila buduća, ali je sortirala prije newest prefiksa. Gate sada dopušta novi prefiks dana baseline snapshot-a ili kasniji, sve dok nije budući; odbija datum prije snapshot-a (`nova-migracija-ne-sortira-poslije-baselinea`). Budući prefiksi u postojećem baselineu su historijski zapisi, ne dokaz da su takve migracije još na čekanju. Test potvrđuje da današnji prefiks prolazi uz postojeći 2028 prefiks, a datum prije snapshot-a pada.
2. **Nedostajući/nepotpun release-order manifest prolazio je.** I `order = {}` i `{ migrations: [] }` vraćali su `problems: []`; CLI je uz to gutao grešku čitanja `order.json` i zamjenjivao je praznim objektom. Gate sada zahtijeva niz sa tačnim brojem i redom svih migracija, prijavljuje nepotpun manifest, a CLI ne potiskuje I/O/JSON greške.

Stale ili bez razloga prihvaćeni historical defects sada ne nestaju tiho: baseline acceptance mora odgovarati aktivnom problemu, imati reason i koristiti se; zastarjeli waiver je greška. Testovi pokrivaju stale acceptance.

**Operativna posljedica:** najveći zamrznuti prefiks je `20280118120000`, dok je današnji datum `2026-12-19`. Zato trenutno ne postoji legalan obični 14-cifreni prefix koji istovremeno sortira poslije tog maksimuma i nije budući. Korekcija ne uvodi budući prefix, ne preimenuje historiju i ne dodaje migraciju; ona zatvara tihi backdating put i ostavlja svaku novu migration-directory promjenu fail-closed dok se ne odobri zasebna timeline politika. Ovo je posljedica postojeće baseline politike, ne prešutna iznimka.

Lokalni dokaz nakon korekcije: `migration-timestamps.test.mjs` **14/14**; `db:migration-timeline:check` prolazi na 155 migracijama, 106 budućih (baseline freeze), 4 odobrena historijska defekta, 0 novih budućih. Nema schema migracije ni DB izmjena. CI/redeploy za ovu post-review korekciju još nisu potvrđeni.
