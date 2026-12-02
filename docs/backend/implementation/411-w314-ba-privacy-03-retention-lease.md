# W3.14 — `BA-privacy-03`: retention ima tokenizovan lease koji se obnavlja

**Datum:** 2026-12-02
**Nalaz:** [`BA-privacy-03`](../audits/11-privacy.md#ba-privacy-03--retention-redis-lock-može-isteći-i-obrisati-tuđi-lease) (P1, `privacy`)
**Veze:** [`W3.13`](410-w313-ba-privacy-02-erasure-step-manifest.md) (`BA-privacy-02`, durable manifest u anonimizaciji), [`W3.15`](EXECUTION-PLAN-REMAINING.md) (`BA-privacy-04`, audit redaction)

## 1. Nalaz

Retention je zaključavao kategoriju sa:

```ts
const locked = await this.redis.set(lockKey, '1', 'PX', privacyLimits.staleJobMs, 'NX'); // 30 min
…
finally { await this.redis.del(lockKey).catch(() => 0); }
```

Dvije greške, obje nevidljive dok posao ne preživi TTL:

- **TTL (30 min) je kraći od budžeta posla (240 min).** Noćni prolaz smije raditi do četiri sata, pa dug run **izgubi** lock dok još briše. Drugi worker (noćni na drugoj repliki, ili ručni „Pokreni sada") tada legalno uzme kategoriju, i dvije destruktivne petlje rade iste tabele.
- **Lock nije imao vlasnika.** `DEL` u `finally` nije bio compare-and-delete, pa je worker čiji je lease već istekao brisao lock **novog** workera — i time puštao trećeg unutra.

Acceptance nalaza: *posao duži od 30 min ostaje ekskluzivan; stale owner ne može obrisati novi lease.*

## 2. Rješenje

### 2.1 Lease umjesto zastavice — `retention/retention-lease.ts`

| Operacija | Prije | Sada |
| --- | --- | --- |
| acquire | `SET key '1' PX 30min NX` | `SET key <token> PX 5min NX`, token = `randomUUID()` |
| renew | nije postojao | Lua: `if GET key == token then PEXPIRE key ttl` |
| release | `DEL key` | Lua: `if GET key == token then DEL key` |
| heartbeat | nije postojao | `keepAlive()` prije **svakog** batcha |

TTL je sada **5 min** (`retentionLeaseTtlMs`), a renewal **90 s** (`retentionLeaseRenewMs`): ekskluzivnost drži **obnavljanje**, a ne dug TTL, pa mrtav worker oslobodi kategoriju za pet minuta umjesto za pola sata.

### 2.2 Posao se zaustavlja kad lease padne

`execute()` zove `lease.keepAlive()` **prije** svakog batcha. Ako ključ više nije naš (TTL je istekao i drugi worker ga je uzeo, ili ga je operator obrisao), `keepAlive` baca `RetentionLeaseLostError` i petlja staje — **nijedan dalji delete se ne izvršava**. Prije je jedini signal bio TTL, koji je bio duži od… ničega: run je nastavljao po isteklom locku.

### 2.3 Fencing: ishod runa piše samo vlasnik

`RetentionRun` dobija kolonu **`leaseToken`** (aditivna migracija `20271202200000_w314_retention_lease_fencing`, `VARCHAR(64)`, nullable). Svaki terminalni upis ide kroz `writeRun()`:

```ts
await this.prisma.retentionRun.updateMany({ where: { id: runId, leaseToken: lease.token }, data });
if (written.count === 0) throw new RetentionLeaseLostError(category);   // someone else owns it
```

Zombi worker zato ne može upisati `COMPLETED`/`PARTIAL`/`FAILED` u tuđi run; njegov jedini efekat je log `privacy_retention_run_fenced`. Bez ovoga bi „stale owner ne dira tuđi lease" vrijedilo za Redis, ali ne i za bazu — a baza je ono što operater čita.

### 2.4 Napušteni `RUNNING` redovi, sada tačno

`releaseStaleRuns(now)` je označavao `RUNNING` redove starije od `staleJobMs` (30 min) kao `FAILED`. Pošto lease sada ističe za 5 min i novi worker ga legalno preuzme, red bi još 25 min izgledao kao da radi. Novi `failAbandonedRuns(category, now)` se zove **tek kad lease držimo** — tada nijedan drugi worker ne može izvršavati tu kategoriju, pa je svaki `RUNNING` red te kategorije po definiciji napušten, bez obzira na starost. Skopiran je na kategoriju (`updateMany` sa `{ category, status: 'RUNNING' }`), pa tuđi redovi ostaju netaknuti.

## 3. Dokaz

**Unit, bez baze i bez Redis-a — `retention-lease.spec.ts` (6):**

1. acquire piše **token**, ne `'1'`, i drugi acquire u istoj kategoriji vraća `null`;
2. **posao deset puta duži od TTL-a ostaje ekskluzivan**: kroz 30 `keepAlive` ciklusa ključ nikad ne istekne, a `acquire` druge strane stalno vraća `null`; tuđi token ne može produžiti ključ (`renew() === false`);
3. `keepAlive` baca `RetentionLeaseLostError` čim ključ pređe drugom vlasniku (i poruka imenuje kategoriju);
4. **stale owner ne može obrisati novi lease**: `release()` vraća `false`, novi token ostaje u ključu (stari `DEL` bi ga ovdje obrisao);
5. skripte su zaista compare-and-pexpire i compare-and-delete (`GET == ARGV[1]` u oba, `PEXPIRE`/`DEL` različito) — nigdje slijepi `DEL`;
6. granice: TTL 5 min, renewal < TTL/2.

**Servis, bez baze — `retention.service.lease.spec.ts` (5):** sa lažnim satom (`jest.setSystemTime`) i batchom od 100 s:

1. run od **40 batch-eva (~66 min)** — daleko preko TTL-a — završi `COMPLETED`, lease je obnovljen **>10** puta, ključ je na kraju slobodan, a svaki terminalni upis nosi `leaseToken`;
2. kad lease padne poslije trećeg batcha, **četvrti batch se izvrši pa petlja stane** (peti i dalji ne), nijedan `COMPLETED`/`PARTIAL` upis se ne dogodi, a novi vlasnikov ključ **preživi** (stari ga ne obriše);
3. napušteni `RUNNING` redovi se markiraju `FAILED` tačno jednom i **samo za tu kategoriju**;
4. dok drugi drži lease, `runCategory` baca `ALREADY_RUNNING` i **ne kreira** run red;
5. upis koji ne prođe fence (`count = 0`) tretira se kao izgubljen lease — run se ne predstavlja kao završen.

**Integracija, stvarni PostgreSQL — `retention.integration.spec.ts` (+1):** red sa `leaseToken='owner-A'` se **ne mijenja** upisom sa `owner-B` (`count = 0`, status ostaje `RUNNING`), a mijenja se sa `owner-A` (`count = 1`). Uz to je lažni Redis u integraciji dobio `eval` sa istom semantikom, pa svi postojeći scenariji (uključujući `ALREADY_RUNNING`) rade nad lease ugovorom, ne nad starom zastavicom.

Lokalno: `jest src/modules/privacy` — **31 suite / 178 testova** prolazi (3 integracione suite `skipped` bez `PRIVACY_IT_DATABASE_URL`); `tsc --noEmit` i ESLint zeleni; `db:migration-policy:check` **134** migracije, `db:validate` zelen.

## 4. Migracija

```sql
ALTER TABLE "RetentionRun" ADD COLUMN "leaseToken" VARCHAR(64);
```

Aditivno i nullable: postojeći redovi ostaju `NULL` („upisano prije fencinga"), bez backfill-a i bez ijednog reda koji postaje neupisiv retroaktivno. `expectedSchemaMigration` je podignut na novu migraciju, a `database-runtime-contract.spec.ts` pinuje literal svjesno.

## 5. Granica

- **`keepAlive` je kooperativan, ne preemptivan.** Ako jedan batch traje duže od TTL-a (5 min), ključ istekne usred batcha i drugi worker može ući. Batch je bounded (`privacyLimits.batchSize` = 500 redova), ali garancija je vezana na renew **između** batch-eva; pozadinski timer bi to pokrio, ali unosi sopstveni lifecycle u worker i zato je izostavljen — dokumentovano, ne prećutano.
- **DB fencing pokriva terminalne upise, ne same delete operacije.** Delete-i su zaštićeni lease-om (petlja staje); fencing osigurava da zombi ne može **tvrditi** ishod. Stroži DB-level lock (advisory lock po kategoriji) bio bi alternativna implementacija iz nalaza; izabran je lease jer retention već koristi Redis i ne uvodi novu zavisnost u transakcije.
- **Noćni marker (`privacy:retention:night:*`) nije dirán** — to nije destruktivni lock, nego idempotencijski marker sa 36 h TTL-a; nema vlasnika koga bi trebalo štititi.
- **Bez promjene API-ja i UI-ja**: `runCategory` i dalje baca `ALREADY_RUNNING`; operator ne dobija nova polja.
