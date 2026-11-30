# W2.51 — `BA-security-07`: bulk reset ima durable operation/retry manifest

**Datum:** 2026-12-11 · **Nalaz:** `BA-security-07` (P2, `security`) · **Status:** zatvoreno · **Veličina:** L

## 1. Nalaz

Bulk password reset je bio **jedan poziv koji sve radi u memoriji petlje**. Jedini trag o tome šta se
stvarno dogodilo bio je HTTP odgovor (`failedUsers`, `pendingUsers`, `status`) i `Logger.warn` red u
logu. Ako proces padne u sredini, ako proxy vrati timeout ili ako operater izgubi odgovor, posljedice
su iste:

- **nema operation ID-ja** — niko ne može reći koja je operacija bila u toku ni kada je počela;
- **nema per-target stanja** — zna se samo koliko ih je ukupno uspjelo, ne **koji** račun nije blokiran
  i zašto;
- **nema retryja** — `PARTIAL` je bio terminalan; „pokreni ponovo" je bio nedokazan ljudski workaround
  (i pravi novi run bez ikakve veze sa prethodnim);
- **nema načina da se stanje pročita** — audit zapis je agregat, a ne status operacije.

Acceptance iz audita: *restart usred operacije nastavlja rad, a operator vidi terminalni status bez
PII curenja.*

## 2. Korekcija

### 2.1 Manifest je prvi upis, prije ijednog bloka

Dvije nove tabele (migracija `20271202170000_w251_bulk_reset_manifest`, isključivo aditivna — bez
`DROP`-a, bez prepisivanja podataka):

| Tabela | Šta nosi |
| --- | --- |
| `BulkPasswordResetRun` | `status` (`RUNNING`/`COMPLETED`/`PARTIAL`), akter, `stepUpMethod`, brojači, `createdAt`/`completedAt` |
| `BulkPasswordResetTarget` | `runId`, `userId`, `subjectHash`, `status` (`PENDING`/`RUNNING`/`BLOCKED`/`SKIPPED`/`FAILED`/`DEAD_LETTER`), `attempts`, `nextAttemptAt`, `lastError` (**kod**, ne poruka), `flagged`, `sessions`, `acceleratorPending`, `acceleratorAttempts`, `blockedAt`, `finishedAt` |

`execute` više ne radi petlju: validira step-up, pročita eligibility listu, **u jednoj transakciji**
zapiše run (`RUNNING`) i po jedan target red za svaki račun, pa tek onda kreće u obradu. Od tog
trenutka operacija postoji nezavisno od procesa koji ju je pokrenuo.

**Bez PII u manifestu.** `subjectHash = sha256("bulk-reset:<runId>:<userId>")` — hash je **per run**,
pa isti račun u dvije operacije ima dva nepoveziva ključa, a `userId` ostaje unutrašnji podatak (potreban
za blokadu) i nikad se ne šalje operatoru.

### 2.2 Claim je uslovni upis (lease), pa dva workera ne mogu uzeti isti target

```ts
const claimed = await tx.bulkPasswordResetTarget.updateMany({
  where: { id, nextAttemptAt: { lte: now },
           status: { in: ['PENDING', 'FAILED', 'RUNNING'] } },
  data: { status: 'RUNNING', attempts: { increment: 1 },
          nextAttemptAt: new Date(Date.now() + bulkResetClaimLeaseMs) },
});
```

`count === 0` znači „neko drugi ga je uzeo" i petlja ide dalje. Claim je istovremeno i **lease**:
proces koji umre držeći target ostavlja red koji se poslije 2 minute ponovo može uzeti. Nema zaključavanja
tabele, nema reda u queueu — manifest je i queue i dokaz.

### 2.3 Retry, backoff i dead letter su kodovi u redu, ne log linije

- Blok (`cutoff` + `mustChangePassword` + opoziv sesija) je jedna transakcija po targetu. Pad transakcije
  = ništa nije upisano za taj račun; target dobija `FAILED`, `lastError = BLOCK_FAILED`, `attempts + 1` i
  `nextAttemptAt = now + [15 s, 60 s, 5 min]` (posljednja stepenica se ponavlja).
- Treći neuspjeh = **`DEAD_LETTER`**, `lastError = BLOCK_EXHAUSTED`, `finishedAt` postavljen. Red ostaje
  vidljiv operatoru; run nikad ne tvrdi da je račun blokiran.
- Akcelerator (Redis `revokeAll` + invalidacija authorization cachea) ima svoj brojač
  (`acceleratorAttempts`, do 5) i svoj flag (`acceleratorPending`). Njegov pad **ne** blokira run i ne
  mijenja `status` targeta: durable cutoff je već commitovan, pa je Redis samo ubrzanje.

### 2.4 Terminalni status se računa iz redova, a ne akumulira

`finalize` učitava target redove i **iz njih** izvodi brojače (`changedUsers` = flagged, `revokedSessions` =
suma, `failedUsers` = `FAILED` + `DEAD_LETTER`, `skippedUsers`, `pendingUsers` = `acceleratorPending`).
Zato nastavljena operacija daje **iste brojeve** kao neprekinuta. Run prelazi u terminalno stanje
(`COMPLETED`/`PARTIAL` + `completedAt`) samo kad nijedan target nije u `PENDING`/`RUNNING`/`FAILED`;
audit zapis se piše **jednom**, na toj tranziciji, a `dedupeKey` je `bulk-password-reset:<operationId>` —
i drugi finalizer i replay poslije restarta daju isti jedan red.

`skippedUsers` (W2.50) ostaje preskok, ne `PARTIAL`: preskočen račun ne čeka nikakav ponovni prolaz.

### 2.5 Nastavak poslije restarta

`BulkPasswordResetResumeDispatcher` (isti obrazac kao `temporary-password-delivery.dispatcher.ts`:
`setInterval` 60 s, `unref()`, `clearInterval` na destroy, re-entrancy guard) svakih minut pita
`resumePending(5)`:

- bira runove koji su `RUNNING` i čiji je `updatedAt` stariji od 30 s (živ worker ih stalno pomjera);
- za svaki poziva isti `processRun` koji koristi i request path — claim po targetu, pa je bezbjedno da
  više instanci radi u isto vrijeme;
- greška jednog runa se loguje i ne zaustavlja ostale.

### 2.6 Status endpoint i runbook

| Ruta | Odgovor |
| --- | --- |
| `GET /security/bulk-password-reset` | zadnjih 10 operacija (najnovije prve), brojači bez targeta |
| `GET /security/bulk-password-reset/:operationId` | jedna operacija: `status`, `createdAt`/`completedAt`, brojači i **per-target** `{ subjectHash, status, attempts, lastError }` |

Obje rute su iza istih guardova (`SessionAuthenticationGuard` + `RoleGuard`, `SUPER_ADMIN`) kao i
`POST`. `:operationId` se validira oblikom `cuid` **prije** upita — neispravan id je `404`
`BULK_RESET_OPERATION_NOT_FOUND` bez ijednog DB poziva, a „ne postoji" i „nije tvoj" daju isti odgovor
(id nije oracle). `execute` sada vraća i `operationId`, pa klijent koji izgubi odgovor zna šta da pita.

**Runbook (operater):**

1. `GET /security/bulk-password-reset` → nađi operaciju (`RUNNING` ili `PARTIAL`).
2. `GET /security/bulk-password-reset/<id>` → pogledaj `targets`; `FAILED`/`DEAD_LETTER` su računi koji
   **nisu** blokirani, `acceleratorPending` su blokirani kojima Redis nije potvrđen.
3. `RUNNING` stariji od ~3 minute bez pomaka: restart nije potreban — dispečer nastavlja sam; ako se ne
   pomjera, provjeri `BulkPasswordResetResumeDispatcher` log (`bulk_password_reset_resumed`) i DB dostupnost.
4. `DEAD_LETTER` targeti: pokreni novu operaciju (novi run, novi `subjectHash`); stari ostaje kao dokaz.
5. Nikad ne „popravljaj" ručno po `userId` — manifest ne nosi adrese ni imena, pa je identifikacija
   računa iz hash-a moguća samo ponovnim izračunom unutar iste operacije.

## 3. Dokazi

| Provjera | Rezultat |
| --- | --- |
| `bulk-password-reset.service.spec.ts` | **19** (4 nova): manifest se commit-uje **prije** prvog bloka (`invocationCallOrder`) i nosi per-run hash, ponovljeni run daje drugi hash za isti račun; tri neuspjela bloka → `DEAD_LETTER` + `BLOCK_EXHAUSTED` + **jedan** audit zapis; restart-scenario (jedan target `BLOCKED` sa `acceleratorPending`, jedan `RUNNING` sa isteklim lease-om, run `RUNNING`) → `resumePending` dovodi do `COMPLETE`; svjež run se ne dira; `operation()` vraća hash/status/attempts i **nijedan** `userId` |
| `bulk-password-reset.controller.spec.ts` | **7** (4 nova): `operationId` u tijelu `POST`-a, PII-free `GET` po id-u, `404` sa kodom, `404` za neispravan oblik **bez** DB poziva, lista zadnjih operacija |
| `bulk-password-reset.resume-dispatcher.spec.ts` | **5** — jedan bounded prolaz, dva prolaza se ne preklapaju, lock se oslobađa poslije greške, timer je `unref`-ovan i čišćen |
| `bulk-password-reset.integration.spec.ts` (CI, Postgres) | scenariji nepromijenjeni; sada izvršavaju i manifest (run + target redovi), a `bulkPasswordResetRun.deleteMany` čisti fixture |
| `security` modul | **15 suite / 124 testa** prolazi (2 integracione suite preskočene bez `PRIVACY_IT_DATABASE_URL`) |
| Gate-ovi | `nest build`, `eslint --max-warnings=0` (security), `wiring:check` (**99 controllera / 637 ruta**), route coverage **142/350** bez promjene baseline-a, `db:migration-policy:check` (**131 migracija**), `check-api-error-i18n`, `check-docs-content`, `audit:traceability` |

## 4. Granica

- **Jedan target = jedna transakcija.** Velika instalacija (desetine hiljada lokalnih računa) i dalje radi
  target po target; manifest to čini **nastavivim**, ne bržim. Batch/queue (npr. `IntegrationJob`) nije
  uveden jer bi dodao drugi izvor istine uz manifest.
- **Retencija manifesta nije uvedena.** Redovi su mali i bez PII (hash + kodovi), ali rastu sa svakom
  operacijom; čišćenje starijih od N dana je operatorska odluka istog tipa kao audit retencija.
- **Manifest nema FK na `User`.** Namjerno: operacija ne smije blokirati brisanje računa, a račun
  obrisan u međuvremenu ionako ne može biti blokiran — `lockUserForBulkReset` ne nađe red, pa target
  završi kao `SKIPPED` (isti ishod kao W2.50 preskok), bez lažnog `PARTIAL`. FK postoji samo
  `Target → Run` (`ON DELETE CASCADE`), pa se operacija briše kao cjelina.
- **Lease je fiksan** (2 min). Target čiji blok traje duže od lease-a može teoretski biti preuzet dvaput;
  blok je idempotentan (uslovni flag, re-assert cutoff, opoziv samo živih sesija), pa je posljedica
  ponovljen rad, ne dupli efekat.
- `BA-security-08` (journal identifikatori bez maksimalnih granica) ostaje otvoren — `W2.52`.
