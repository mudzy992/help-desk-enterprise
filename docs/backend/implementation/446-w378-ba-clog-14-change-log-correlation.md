# W3.78 — `BA-clog-14`: red, uzrok i mjesto u redu

**Datum:** 2027-01-07
**Nalaz:** [`BA-clog-14`](../audits/43-change-log.md#9-tamper-evidence-i-append-only-zaštita) (nema request/transaction/causation/idempotency ID-a ni total order sequence, P2)
**Veze:** [`W3.72`](440-w372-ba-clog-08-append-only-chain.md) (lanac i append-only trigger — kolone koje se poslije ne mijenjaju), [`W3.73`](441-w373-ba-clog-09-actor-snapshot.md) (isti obrazac „snapshot on write"), [`W3.76`](444-w376-ba-clog-12-change-log-retention.md) (indeksi i mjerenje), [`W3.77`](445-w377-ba-clog-13-compact-change-log-diff.md) (hash envelope i verzije)
**Migracija:** **da** — `20271230100000_w378_change_log_correlation` (add-only: četiri kolone, sekvenca, tri indeksa; `prisma migrate deploy`).

## 1. Defekt

Log je odgovarao na „šta se promijenilo", ali ne na tri pitanja koja se postavljaju prva:

1. **„Kojim redom?"** `createdAt` je uređivao redove *unutar* particije (lanac ga pomjera za `+1ms`), ali dvije particije mogu imati red u istoj milisekundi. Među particijama nije postojao nikakav totalni red — samo dvije vremenske oznake koje se mogu poklopiti.
2. **„Koji zahtjev je ovo napisao?"** Ni `requestId`. Red se nije mogao povezati s access-log linijom koja je operaciju odobrila, pa je istraga bila nagađanje: „neko je u 09:14 promijenio auth mode".
3. **„Je li ova operacija već zabilježena?"** Ni ključa za idempotenciju. Retry klijenta ili job-a pisao je **drugi** red — log je tvrdio da se stvar dogodila dva puta.

## 2. Šta je sada ugovor

### 2.1 `sequence` — jedan red za cijeli log

`ChangeLog.sequence BIGINT` dolazi iz **jedne** database sekvence (`nextval`), sa defaultom na koloni:

- `nextval` je atomičan i monotono rastući, pa paralelni pisci dobijaju strogi red **bez** ijednog locka (globalni lock bi stavio svaki change-log upis u jedan red čekanja);
- praznine su očekivane (transakcija koja se rollback-uje potroši vrijednost) — zato je to *red*, ne *brojač*;
- vrijednost je `BIGINT` i **nikad** se ne pretvara u `number`: čitač je vraća kao decimalni string, jer bi iznad 2^53 zaokruživanje pretvorilo red u izjednačenje.

**Stare redove ne numerišemo.** Redovi napisani prije ove migracije imaju `sequence = NULL`; čitač to kaže (`sequence: null`), a ne izmišlja red iz `createdAt`-a. To je isti princip kao `hashVersion = 0` za redove prije lanca: nedokazivo se prijavljuje kao nedokazivo.

### 2.2 Red i verifikator

`sequence` **nije** u hash envelope-u, i to je svjesno: baza ga dodjeljuje pri upisu, pa vrijednosti nema u trenutku kad se hash računa. Red se ipak provjerava — verifikator zahtijeva da `sequence` **raste duž lanca unutar particije** (`SEQUENCE_OUT_OF_ORDER`), a red koji je stariji a tvrdi veći broj znači da je jedan od dvaju zapisa pomjeren. Premještanje reda nije UPDATE koji aplikacija može napraviti: append-only trigger ga odbija, a maintenance sesija ga imenuje i bilježi.

### 2.3 Korelacija

| kolona | odakle | šta dokazuje |
|---|---|---|
| `requestId` | `getRequestId()` (isti `AsyncLocalStorage` koji puni access log), ili eksplicitno | red pripada tom zahtjevu |
| `causationId` | pozivalac koji zna uzrok (kaskada, replay, job) | ovo je posljedica onoga što imenuje |
| `idempotencyKey` | pozivalac koji ponavlja operaciju | ista operacija ne može biti zapisana dvaput |

Sva tri su **opciona**. Odsustvo je `null`, ne „nepoznato": background upis bez zahtjeva zaista nema request, i izmišljanje UUID-a bi bilo tvrdnja bez osnova. Eksplicitni `requestId` pobjeđuje ambijentalni — replay alat koji radi unutar svog zahtjeva mora imenovati zahtjev koji ponavlja, ne svoj.

Dužina je ograničena (`changeLogCorrelationLimits.maximumLength = 200`, `CHANGE_LOG_CORRELATION_INVALID`): 200 znakova pokriva UUID, ULID, W3C `traceparent` i radni broj incidenta, a odbija vrijednost koja je zapravo payload.

### 2.4 Idempotencija je index, ne provjera

`@@unique([entityType, idempotencyKey])` — PostgreSQL `NULL` u unique indexu ne poredi, pa redovi bez ključa nisu pogođeni. Drugi upis sa istim ključem **ne može** proći; rekorder prevodi `P2002`/`23505` u `CHANGE_LOG_IDEMPOTENCY_REPLAY`, sa imenovanim uzrokom umjesto driver greške. Provjera nije „select pa insert" — to je race, a index nije.

### 2.5 Hash v3

`hashVersion = 3` dodaje `requestId`, `causationId`, `idempotencyKey` u envelope. Prepisan `requestId` više ne pokazuje na drugi zahtjev uz netaknut sadržaj — red prestaje da se verifikuje. Redovi v1/v2 se i dalje provjeravaju envelope-om pod kojim su napisani; v3 je **default** za nove redove, a verifikator uvijek prolazi eksplicitnu verziju iz reda.

### 2.6 Čitanje

- API (`ChangeLogListEntry`, routing i SLA DTO) sada nosi `sequence`, `requestId`, `causationId`;
- `change-log-integrity.js trace --request=<id> | --causation=<id> [--limit=<n>] [--json]` čita red po red, u redoslijedu `sequence`, ograničeno na 1000. Prazan rezultat nije greška — ispis to i kaže.

## 3. Šta ovaj paket NE tvrdi

1. **Nema `transactionId` kolone.** Prisma ne izlaže PostgreSQL xid bez dodatnog upita po redu, a `xid8` je cluster-interni brojač koji bi se takmičio sa `sequence` kao drugi red — dva reda za istu stvar. Redovi iste transakcije dijele `requestId` i `causationId`, što je ono što istraga traži. Prava transakciona korelacija ostaje moguća kasnije, kroz jedan eksplicitni `SELECT pg_current_xact_id()` po transakciji, ne po redu.
2. **Nema backfill-a.** Vidi §2.1.
3. **Idempotencija nije automatska.** Rekorder je poštuje kada je pozivalac imenuje; HTTP sloj i dalje ima svoj `RequestIdempotencyService`. Spajanje tih dvaju (da se ključ zahtjeva automatski prenese u log) je sljedeći korak, ne ovaj — i zahtijeva odluku šta je „ista operacija" za svaki endpoint.
4. **Korelacija nije potpisana.** `requestId` dokazuje šta je aplikacija zapisala, ne šta je access log rekao; njihovo poređenje je posao istrage, ne verifikatora.
5. **`sequence` ne zamjenjuje lanac.** Red govori *kada*, lanac govori *da se ništa nije promijenilo*. Provjeravaju se zajedno.

## 4. Dokaz

- `change-log-correlation.spec.ts` — **6 testova**: ambijentalni `requestId`, `null` van zahtjeva, eksplicitni pobjeđuje, trim/prazno, predugačak i ne-string (`CHANGE_LOG_CORRELATION_INVALID`), tip greške;
- `change-log-correlation.integration.spec.ts` (PostgreSQL) — **3**: red raste bez aplikacionog sekvenciranja i `trace` vraća oba reda po `requestId`; replay sa istim ključem → `CHANGE_LOG_IDEMPOTENCY_REPLAY` i **jedan** red; dva različita ključa → dva reda;
- `verify-change-log-chain.correlation.spec.ts` — **5**: v3 lanac prolazi; prepisan `requestId` → `HASH_MISMATCH`; `SEQUENCE_OUT_OF_ORDER`; dva reda s istim redom; legacy (`sequence = null`) se ne poredi;
- `record-change-log.chain.spec.ts` — **+4**: korelacija u redu i u hashu, `null` van zahtjeva, replay imenovan, tuđi konflikt **nije** preimenovan;
- `compute-change-log-hash.spec.ts` — **+1**: v3 se mijenja sa svakim od tri ida, stabilan na redoslijed argumenata;
- `list-change-logs.spec.ts` — **+2**: `sequence` kao string bez gubitka preciznosti (`9007199254740993`), `null` za stare redove;
- `change-log-integrity.spec.ts` (CLI) — **+4**: `trace` po requestu/kauzi, granica 1000, prazan ispis, crtica za red bez sequence;
- modul `change-log` **318 testova**; ciljane suite (change-log, cli, privacy, settings, routing, sla, common/database) **1061 test**;
- `check-migration-policy` ✓ 147 migracija, `db:generate` ✓, `check-generated-prisma` ✓, `nest build` ✓, eslint ✓; frontend `tsc -b` ✓, panel spec ✓.
