# W3.16 — `BA-clog-05`: change log se commitа sa mutacijom, ne pored nje

**Datum:** 2026-12-03
**Nalaz:** [`BA-clog-05`](../audits/43-change-log.md#8-transaction-atomarnost) (P1, `change-log`)
**Veze:** audit 43 §8 (transaction atomarnost) i §17 (`05,15` — branded transaction API); [`W3.15`](412-w315-ba-privacy-04-audit-redaction-epoch.md) (`BA-privacy-04`, isti obrazac: dokaz se piše u istoj transakciji)

## 1. Nalaz

`recordChangeLog` je primao bilo šta što ima `.changeLog.create`:

```ts
export type ChangeLogPrismaClient = { readonly changeLog: { create: … } };
```

Zato su u istoj bazi postojala dva poziva koja se kompajliraju isto, a ponašaju se različito: `recordTicketChange(tx, …)` unutar `$transaction` (log pada zajedno sa mutacijom) i `recordTicketChange(this.prisma, …)` nad root klijentom (log se commitа u **svojoj** transakciji, prije ili poslije mutacije). Posljedica je historija koja opisuje stanje koje nikad nije postojalo — ili stanje koje je promijenjeno bez zapisa. Audit je tražio: *mutation i log commitaju zajedno ili koriste durable outbox; API prihvata samo branded transaction context; root wrapper sam otvara transakciju i izvršava mutation callback.*

## 2. Rješenje

### 2.1 Branded transaction context — `change-log/change-log-transaction.ts`

- `ChangeLogTransaction` je **jedini** tip koji `recordChangeLog` prihvata.
- `asChangeLogTransaction(client)` odbija root klijent: Prisma uklanja `$connect`/`$disconnect`/`$on`/`$use`/`$extends` sa interaktivnog transaction klijenta, pa je „može li ovaj klijent sam otvoriti transakciju?“ stvarno runtime pitanje, a ne konvencija imena. Root klijent ⇒ `ChangeLogTransactionError` sa kodom **`CHANGE_LOG_OUTSIDE_TRANSACTION`**, prije ijednog upisa.
- `withChangeLog(client, callback)` je root convenience wrapper iz nalaza: root klijent ⇒ otvara `$transaction`; klijent koji je **već** transakcija ⇒ adopcija (poziv `$transaction` nad transaction klijentom otvorio bi drugu, odvojenu transakciju — ista greška u drugom odijelu).

### 2.2 Log helperi: adopcija ili sopstvena transakcija

Sedam helpera koji pišu change log (`recordTicketChange`, `recordCollaborationChange`, `recordSlaChange`, `recordTemplatesChange`, `recordKnowledgeArticleChange`, `recordConfidentialAccessAudit`, `recordConfigVersionChange`) sada idu kroz `withChangeLog`:

- poziv iz transakcije (mutacija + log u istom `$transaction`) ⇒ **adopcija**, log je dio istog commita;
- poziv sa root klijenta (npr. log čitanja povjerljivog ticketa, gdje nema mutacije da mu se pridruži) ⇒ helper otvara transakciju sam, pa log nikad ne visi u autocommit-u.

`setting`/`routing`/`install`/`csat` upisi već žive unutar `$transaction` i sada samo brendiraju svoj klijent (`asChangeLogTransaction`).

### 2.3 Jedan stvarno neatomaran tok je popravljen

`TicketsAgentCollaborationService.addLink`/`removeLink` su radili `ticketLink.create/delete` pa `recordLinkChange(this.prisma)` — bez transakcije, i sa realtime publish-om prije commita. Sada link, change log i sistemski događaji na oba ticketa idu u **jednoj** transakciji, a realtime fan-out (`publishLinkEvents`) se izvršava tek poslije commita. Obezbjeđeno testovima servisa.

Ostali tokovi na koje je nalaz ciljao (`archive-closed-ticket`, `waiting-for-user`, `guardrails`, `bulk`, `split`, `create-ticket`, `update-ticket`) već su bili unutar `runGuardrailEffectTransaction`/`$transaction`; sada im je i tipski nemoguće izaći iz transakcije.

### 2.4 Traceability matrica koja se provjerava

`change-log/change-log-contracts.ts` mapira **entity type → modul → funkcija → kako je transakcija garantirana** (`adopts-or-opens` ili `adopts`) za svih 14 mjesta upisa. `change-log-contracts.spec.ts` čita stvarne fajlove i tvrdi:

1. svaki `changeLogEntityTypes` value je pokriven (novi tip bez mjesta upisa pada);
2. svaki navedeni modul postoji, izvozi navedenu funkciju i piše kroz `recordChangeLog`;
3. svaki modul sadrži marker koji odgovara deklarisanoj garanciji (`withChangeLog(` ili `asChangeLogTransaction(`);
4. **nijedan** poziv `recordChangeLog(...)` ne prima sirov klijent — argument je brendirani callback parametar ili eksplicitna adopcija;
5. sam recorder i dalje traži `ChangeLogTransaction` i runtime guard.

Ovo je odgovor na „sam broj call siteova ne dokazuje coverage“: matrica je izvršna, ne opisna.

## 3. Dokaz

**`record-change-log.transaction.spec.ts` — 5:**

1. root klijent ⇒ `ChangeLogTransactionError`, **nula** upisa (nema historije bez mutacije);
2. transaction klijent ⇒ prihvaćen i brendiran, upis prolazi;
3. `withChangeLog` nad root klijentom otvara **jednu** transakciju i u njoj commitа mutaciju + log;
4. `withChangeLog` nad već otvorenom transakcijom **adoptira** je — `$transaction` se ne poziva drugi put (nema tihe druge transakcije);
5. callback koji baca ⇒ ništa nije upisano.

**`change-log-contracts.spec.ts` — 5:** matrica pokriva sve entity tipove; svaki modul postoji i piše kroz recorder; garancija iz matrice postoji u izvoru; nijedan poziv ne prima sirov klijent; recorder odbija root klijent.

**`change-log-transaction.integration.spec.ts` — 4 (stvarni PostgreSQL):** `recordChangeLog(prisma, …)` baca `CHANGE_LOG_OUTSIDE_TRANSACTION` i broj redova se ne mijenja; `withChangeLog` commitа `AppSetting` red i log zajedno; callback koji baca poslije upisanog loga ostavlja **nula** `AppSetting` redova i **nijedan** novi log red; `recordSlaChange` (read-path helper) radi i sa root klijentom jer sam otvara transakciju.

**`tickets-agent-collaboration` testovi** (postojeći, 8) prolaze sa novim transakcionim `addLink`/`removeLink`.

Lokalno: `jest src/modules/change-log src/modules/tickets src/modules/sla src/modules/settings src/modules/templates src/modules/knowledge-base src/modules/install src/modules/routing src/modules/config-versioning` — **319 suite / 1727 testova** (85 skipped bez baze); `tsc --noEmit`, ESLint zeleni.

## 4. Migracija

Nema. Paket ne mijenja šemu — mijenja ko smije pisati u postojeću tabelu i u kojoj transakciji.

## 5. Granica

- **Brand je runtime provjera, ne kriptografski dokaz.** Klijent bez `$connect`/`$disconnect` (stvarni Prisma transaction klijent) prolazi; bilo koji drugi objekat sa `.changeLog` takođe. Ono što je nemoguće je proslijediti **root** klijent — a to je bila jedina stvarna greška.
- **`withChangeLog` ne može popraviti tok koji je mutaciju već commit-ovao prije poziva helpera.** Zato je §2.3 popravio jedini takav tok koji je nađen; matrica i testovi čuvaju da se novi ne pojave neprimijećeno.
- **Realtime publish nije u transakciji** (i ne može biti): u `addLink`/`removeLink` sada ide tek poslije commita, pa se događaj ne može objaviti za promjenu koja je poništena.
- **Durable outbox iz nalaza nije uveden**: change log ostaje u istoj bazi kao i mutacija, pa mu transakcija daje jaču garanciju od outbox-a (nema prozora u kojem su oba zapisa „prihvaćena ali ne commitovana“). Outbox bi bio potreban tek kad bi log išao u drugi sistem.
