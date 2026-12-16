# W3.76 — `BA-clog-12`: retention koja preživljava lanac

**Datum:** 2027-01-05
**Nalaz:** [`BA-clog-12`](../audits/43-change-log.md#12-retention-i-storage-growth) (nema retention/legal-hold/partitioning/`createdAt` indeksa ni storage-growth budžeta, P2)
**Veze:** [`W3.72`](440-w372-ba-clog-08-append-only-chain.md) (append-only, `sealedAt`, checkpoint — ovaj paket je prvi **proizvođač** sealed redova), [`W3.75`](443-w375-ba-clog-11-versioned-diff-parser.md) (verzovani čitač — verzija 3 se ovdje uvodi), [`W3.74`](442-w374-ba-clog-10-bounded-history-reads.md) (isti princip: upit mora imenovati opseg)
**Migracija:** **da** — `20271229100000_w376_change_log_retention` (samo indeks, nedestruktivno; `prisma migrate deploy`).

## 1. Defekt

Change log nije imao životni ciklus. Konkretno:

- **nijedan indeks nije odgovarao na pitanje koje retention pita** — „redovi ovih entity klasa stariji od ovog trenutka". Postojao je `(entityType, entityId)` za historiju jednog subjekta i `(chainPartition, createdAt, id)` za lanac, ali svaki retention scan bio je sekvencijalni prolaz + sort cijele tabele. Politika se mogla napisati, ali ne izvršiti na instalaciji dovoljno velikoj da je potrebna;
- **retention je prepisivao `diff` u `{ redacted: "[redacted]" }`**, oblik koji nije obećavala nijedna verzija. `W3.75` je takav red mogao samo proglasiti `invalid` — istinito, ali beskorisno: čitaocu je jednako izgledalo „pokvaren zapis" i „sadržaj je uklonjen po politici";
- **nije bilo mjerenja**: broj redova i bajtova nije bio poznat nikome do diska. Jedan ticket update kopira cijeli description u `before`, `after` i svaki `changes` unos, pa broj redova nije mjera rasta;
- **nije bilo pravila za brisanje**: red se nije smio obrisati (lanac), a nije se znalo ni kada bi smio.

## 2. Šta je sada ugovor

### 2.1 Sadržaj odlazi prije reda

Retention **pečati** red: `diff` postaje verzovani sealed payload, red ostaje.

```json
{ "version": 3, "sealed": { "reason": "retention" } }
```

- `sealedAt` i dalje postavlja **database trigger** u istoj naredbi — aplikacija ne mora da pamti polje koje trigger posjeduje, a pozivalac ga ne može zaboraviti;
- `version: 3` je dodat u `changeLogDiffVersions`, a `maximumSupportedChangeLogDiffVersion` odvaja „šta pišem" (`v2`) od „šta čitam" (3). Bez toga bi čitač svaki redak koji je retention obradio proglasio „iz novijeg builda";
- parser vraća `status: 'sealed'` i `sealedReason`, sa `diff: null` — **nema izmjene koju bi prikazao**, ali ima odgovor na pitanje zašto je nema;
- stari `{ redacted: "[redacted]" }` redovi se prepoznaju po **tačnom obliku** (jedan ključ, `redacted`, neprazan string), ne po rječniku: `v2` red koji slučajno ima polje `redacted` ostaje `v2`, a objekt sa tim ključem i još nečim ostaje nečitljiv;
- `version: 3` bez razloga je `invalid`, ne `unsupported`: verzija je poznata, red je oštećen.

Prikaz (routing i SLA panel) sada razlikuje tri stanja koja su prije izgledala isto: **novija verzija**, **oštećen zapis**, **sadržaj uklonjen** — i, kod uklanjanja, **retention politikom** od **zahtjeva za brisanje**. Svi ključevi su u bs i en.

### 2.2 Period je po entity klasi

`changeLogRetentionPeriods.defaults` imenuje period po klasi (ticket 730 dana, attachment 365, config version 365, routing/SLA/settings 1095…). To nije jedna cifra za sve jer „config verzija" i „opis tiketa" nisu ista vrsta podatka. `dueChangeLogEntityTypes(cutoff, now)` vraća klase kojima je period prošao — dovoljno da operater vidi šta će posao obuhvatiti prije nego ga pokrene.

### 2.3 Svaki potez je ograničen i imenovan

`assertChangeLogRetentionScope` odbija:

- praznu listu entity klasa (`CHANGE_LOG_RETENTION_SCOPE_REQUIRED`) — „sve" nije politika;
- `take` van `1..500` (`CHANGE_LOG_RETENTION_TAKE_INVALID`), isti razlog kao kod čitanja: serija od 500 pečata u jednoj transakciji je već dug posao na tabeli u koju proizvod piše;
- cutoff koji nije datum.

`listChangeLogsDueForRetention` traži **najstarije prve** (`createdAt asc, id asc`), pa se posao može nastaviti ako se prozor skrati. `countChangeLogsDueForRetention` koristi **isti** filter — pregled nije procjena.

### 2.4 Legal hold je apsolutan

`resolveChangeLogLegalHoldEntityIds` spaja subjekte pod holdom iz dva mjesta koja ga nose (`Ticket.legalHoldAt`, `User.legalHoldAt`) u jednu sortiranu listu izuzetaka, ograničenu na `legalHoldLookup` (5000). Scan ih izuzima; prazna lista **ne** postaje `notIn: []` (to ne matchuje ništa).

### 2.5 Brisanje samo uz checkpoint, i samo kroz `deleteChangeLogRows`

`purgeSealedChangeLogs` briše **samo pečaćene** redove i **samo** one koje pokriva objavljeni checkpoint (`isCoveredByCheckpoint`). Bez checkpointa, ili ako i jedan red nije pokriven, posao se odbija sa `CHANGE_LOG_PURGE_CHECKPOINT_REQUIRED`.

Razlog je isti zbog kojeg lanac postoji: obrisan red čini da `previousHash` sljedećeg reda pokazuje u ništa, a to je nerazlučivo od neovlaštenog brisanja. Checkpoint je izjava „ovi redovi su bili ovdje i verificirani", i verifikacija se poslije nastavlja od njega.

Brisanje ide isključivo kroz `deleteChangeLogRows` — nikad direktnim `deleteMany` — pa se otvara imenovana maintenance sesija i `ChangeLogMaintenance` bilježi svaku naredbu.

### 2.6 Rast se mjeri i poredi sa budžetom

`readChangeLogStorageReport` mjeri **bajtove koje baza drži** (`pg_column_size`), a ne redove, plus najveći pojedinačni diff i broj sealed redova — po entity klasi i ukupno. Dvije read-only agregatne SQL naredbe; nijedan diff se ne učitava u aplikaciju.

Budžet dolazi **od operatera** (`CHANGE_LOG_STORAGE_MAX_ROWS`, `CHANGE_LOG_STORAGE_MAX_BYTES`), ne iz koda: broj upisan u kod bio bi broj koji niko nije izabrao i bio bi pogrešan za svaku instalaciju osim one iz koje je prepisan. Neispravna vrijednost se tretira kao „nije postavljeno", da tipfeler ne oboji svaki run crveno.

### 2.7 Operater ima komande

```bash
OPS_TARGET_ENVIRONMENT=staging ./ops/run-cli.sh change-log-retention preview --days=730
OPS_TARGET_ENVIRONMENT=staging ./ops/run-cli.sh change-log-retention seal    --days=730 [--entity-types=a,b] [--take=500]
OPS_TARGET_ENVIRONMENT=staging ./ops/run-cli.sh change-log-retention purge   --days=730 [--checkpoint=<id>]
OPS_TARGET_ENVIRONMENT=staging ./ops/run-cli.sh change-log-retention storage
```

`preview` i `storage` su read-only; `seal` i `purge` bez `--apply` prikazuju samo plan. Za stvarni upis dodaj `--apply --reason "…" --operator <admin> --confirm "change-log-retention@staging:<target-fingerprint>"` nakon pregleda cilja. `seal` uklanja sadržaj, `purge` briše pečaćeno uz checkpoint, `storage` poredi veličinu sa budžetom (izlazni kod 2 kad je prekoračen). `preview` i `seal` uvijek izuzimaju subjekte pod holdom.

## 3. Šta ovaj paket NE tvrdi

1. **Nema particionisanja tabele.** Particija bi zahtijevala ključ koji prati particije lanca i operativni posao koji nije u ovom repozitoriju; indeks `(entityType, createdAt, id)` + ograničen posao rješava isti problem bez migracije koja mijenja fizički raspored tabele. Ostaje kao zasebna odluka, ne kao „zaboravljeno".
2. **Nema automatskog zakazivanja.** Paket daje mehanizme i komande; dnevni cron **nije** uključen. Privacy retention framework ima kategorije po **domenu** (i dry-run pravila za njih); change log je poprečni zapis sa periodom po **entity klasi**, što je druga osa — spajanje tih dvaju modela bi značilo ili novu kategoriju koja ne poštuje dry-run pravila, ili period po klasi unutar kategorije po domenu. To je sljedeći korak, svjesno odložen.
3. **Nema export lifecyclea.** Izvoz change loga nije dio ovog paketa.
4. **Purge ne provjerava ponovo lanac.** On se oslanja na checkpoint koji je izdao verifikator (`W3.72`); pokretanje `verify` prije `checkpoint` je i dalje odgovornost operatera.
5. **Pečaćen red ne čuva `reason` razloga.** Retention i dalje postavlja `reason` na marker, jer je i sam razlog bio sadržaj; ko i kada je pečatio ostaje u `ChangeLogMaintenance`.
6. **Periodi su produktni default-i, ne ustav.** Vrijednosti u `changeLogRetentionPeriods.defaults` su početne i mijenjaju se na jednom mjestu; nisu izvedene iz postavki jer change log ne čita settings po redu.

## 4. Dokaz

- `change-log-retention.spec.ts` — **17 testova**: opseg (prazna lista klasa, `take` 0/-1/1.5/501, nevažeći cutoff), `dueChangeLogEntityTypes` (ticket i config version due, routing nije; svjež cutoff → ništa), scan (jedna stranica, `createdAt asc, id asc`, `entityId notIn`, prazna hold lista ne filtrira), `count` isti filter kao scan, seal (maintenance u transakciji za root klijent, `sealedAt` + verzovani payload, `sealedAt: null` u filteru, opseg datuma, bez sesije kad nema posla), seal sa već otvorenom transakcijom **ne** otvara novu, purge (bez checkpointa, red izvan checkpointa, uspješno brisanje kroz helper sa `sealedAt not null`, eksplicitni checkpoint), legal hold merge + bounded upit, izvještaj koristi broj koji je baza upisala a ne broj koji je skeniran, purge skenira samo sealed redove;
- `change-log-storage-report.spec.ts` — **6 testova**: budžet u granicama, oba prekoračenja imenovana, nenaveden limit = „bez mišljenja", env parsing (dobro / smeće / negativno / prazno), report mapira `bigint` u broj i koristi `pg_column_size` + `sealedAt`, prazna tabela → nule;
- `parse-persisted-change-log-diff.spec.ts` — **+6**: sealed v3, legacy marker, `redacted` u v2 redu nije marker, marker sa dodatnim ključem nije marker, v3 bez razloga je `invalid`, novija verzija je sada 4;
- `routing-change-log-panel.spec.tsx` — **+2**: „uklonjeno retentionom" i „uklonjeno zahtjevom za brisanje" su različite poruke;
- retention executor specovi (change/config/knowledge) ažurirani na verzovani sealed payload;
- cijeli modul `change-log` **270 testova**, ciljane suite `change-log + privacy + routing + sla + common/database` **661 prošao**.

## 5. Posljedice

- `BA-clog-13` (dupliranje velikih vrijednosti u `before`+`after`+`changes`) sada ima mjerilo: `largestDiffBytes` iz storage reporta je broj koji taj paket treba da smanji.
- `BA-clog-14` (request/transaction ID) i `BA-clog-15` (mutation coverage) nisu dirani.
- Migracija je nedestruktivna, ali `expectedSchemaMigration` je pomjeren: readiness provjerava da je `20271229100000_w376_change_log_retention` primijenjen.
