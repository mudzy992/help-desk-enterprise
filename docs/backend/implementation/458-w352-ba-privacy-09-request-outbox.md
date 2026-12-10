# W3.52 — `BA-privacy-09`: zahtjev je zapisan prije reda, i to u istoj transakciji

**Datum:** 2027-01-16
**Nalaz:** [`BA-privacy-09`](../audits/11-privacy.md#ba-privacy-09--queue-write-nema-transactional-outbox) (queue write nema transactional outbox, P2)
**Veze:** [`W3.14`](286-w314-ba-privacy-03-retention-lease.md) (lease koji čuva izvršenje), [`W3.51`](457-w351-ba-privacy-08-export-budget.md) (izvoz koji se sada i skraćuje i dokazuje), [`W4.x`](../implementation/…) (zajednički `TransactionalOutboxService`)
**Migracija:** **nema** — `OutboxMessage` postoji od W4, a `RetentionRun.status` je `String`, pa `QUEUED` ne traži promjenu šeme.

## 1. Defekt

Tri ručna zahtjeva u modulu privatnosti imala su tri različite rupe, ali isti korijen: **red je bio jedini dokaz da je zahtjev napravljen.**

| put | šta se dešavalo |
|---|---|
| izvoz (`POST /privacy/exports`) | transakcija upiše `PrivacyExport` (`QUEUED`) i audit, pa `queue.add`. Pad između COMMIT-a i `add`-a ostavlja red koji *izgleda* kao da će se izvršiti, a nijedan posao ne postoji. `maintain()` ga nađe tek na sljedećem maintenance ticku — ili nikad, ako je i on izgubljen. |
| brisanje (`POST /privacy/anonymization/…`) | isto: `privacyErasure` se commit-uje kao `QUEUED`, pa `enqueue()` van transakcije. |
| ručna retencija (`POST /privacy/retention/:category/dry-run`, `/run-now`) | **ništa se ne upisuje.** `queue.add` je bio cijeli zahtjev; ako Redis ne primi posao (ili proces padne prije), administratorov klik nije ostavio ni red, ni audit, ni status — samo osjećaj da je nešto pokrenuto. |

Zajednička posljedica: operator nema gdje vidjeti „zahtjev je primljen, još nije izvršen“, a sistem nema šta ponoviti ako se isporuka izgubi.

## 2. Rješenje: intent u transakciji, isporuka kroz outbox

**`PrivacyIntentService` (`privacy/outbox/privacy-intent.service.ts`).** Tanak sloj nad zajedničkim `TransactionalOutboxService` sa tri teme i **tipiziranim** payloadom:

| tema | dedupe ključ | payload |
|---|---|---|
| `privacy.export.build` | `export:<id>` | `{ kind:'export', exportId }` |
| `privacy.erasure.execute` | `erasure:<id>` | `{ kind:'erasure', erasureId }` |
| `privacy.retention.run` | `retention:<id>` | `{ kind:'retention', retentionRunId, mode }` |

`enqueue` se poziva **unutar** transakcije koja upisuje domenski red, pa `QUEUED` sada znači „zapisano i preuzeto“, a ne „nadamo se da je `queue.add` prošao“. Isti ključ znači da ponovljeni zahtjev (dvostruki klik, retry klijenta) ne pravi drugi intent.

**`PrivacyOutboxDispatcher`.** Jedino mjesto koje za ručni rad privatnosti piše u BullMQ. Radi u **API** procesu (da zahtjev ne čeka) i u **workeru** (da zahtjev čiji je API proces umro ipak bude isporučen): na `onModuleInit`, pa svake 2 s, i na `nudge()` koji kontroler pozove odmah poslije COMMIT-a. `nudge()` nikad ne obara zahtjev — ako padne, red je već trajan, a interval će ga pokupiti.

- **Idempotencija**: `jobId` se izvodi iz entiteta (`export-build-<id>`, `anonymize-user-<id>`, `retention-run-now-<runId>`), pa ponovljena isporuka istog intenta ne pravi drugi posao.
- **Neuspjeh**: isporuka koja baci grešku ostaje u outboxu i ponavlja se po njegovom backoffu; poslije `maxAttempts` postaje dead-letter sa greškom u redu — to je operateru vidljiv dokaz da zahtjev nikad nije stigao do workera (`privacy_intent_dead_letter` u logu).
- **Neispravan payload** je defekt, ne tihi preskok: reader baci grešku, pa red završi u dead-letteru umjesto da se posao izgubi.

**Ručna retencija dobija svoj red.** `RetentionQueueService` u jednoj transakciji upisuje `RetentionRun` sa statusom `QUEUED` (kategorija, mod, `configDays`, ko je tražio) i intent; endpoint vraća `{ queued: true, status: 'QUEUED', runId, category, mode }`. Poslije toga:

- **operator vidi zahtjev** u listi runs (status `QUEUED`, u UI-ju „U redu čekanja“ sa objašnjenjem) — prije je bio nevidljiv do završetka;
- **dvostruki klik** vraća isti red dok je god prvi u redu čekanja;
- **worker izvršava taj red** (`runCategory({ runId })`), a ne kopiju: `QUEUED → RUNNING` je uslovni `updateMany`, pa druga isporuka istog posla ne pokrene kategoriju dvaput (`QueuedRunNotClaimable` → vraća stanje reda);
- **gate (§7.3)** koji odbije izvršenje (nema svježeg dry runa) prebacuje **taj isti** red u `SKIPPED` sa razlogom — zahtjev postoji i njegov ishod je zapisan;
- **zahtjev koji nikad nije isporučen** maintenance poslije sat vremena prebacuje u `FAILED` sa `intent_not_delivered` (`privacy_retention_queue_timeout`), da ne stoji zauvijek u „čeka“.

Scheduled sweep (`sweepNightly`) i dalje pravi svoj red na startu — on nije zahtjev nego posao, i ne prolazi kroz outbox.

**Otkazivanje brisanja** ostaje best-effort uklanjanje posla; čak i ako posao ostane, `execute` traži `QUEUED` erasure i odustaje. Otkazani intent se ne isporučuje ponovo jer ga outbox već označio kao isporučen.

## 3. Dokaz

**Unit (`jest src/modules/privacy`, 256 testova prolazi):**

| fajl | šta tvrdi |
|---|---|
| `outbox/privacy-intent.service.spec.ts` (4) | intent se piše **istom** transakcijom, ključ je izveden iz entiteta, reader prihvata tri validna payloada i odbija payload bez id-a ili sa nepoznatim modom |
| `outbox/privacy-outbox.dispatcher.spec.ts` (5) | jedan posao po temi sa `jobId`-jem iz entiteta; drain prolazi kroz sve teme; „idle“ prekida krug; `retry`/`dead-letter` se ne gutaju; `nudge()` ne obara zahtjev kad Redis padne |
| `retention/retention-queue.service.spec.ts` (4) | `QUEUED` red + intent u jednoj transakciji; drugi klik vraća isti `runId`; završen red se ne reciklira; isključena kategorija ne piše ništa |
| `retention/retention.service.queue.spec.ts` (5) | `runCategory({ runId })` preuzima **taj** red i ne pravi novi; druga isporuka ne izvršava ponovo (preview pozvan jednom); gate odbija → red postaje `SKIPPED`; `failStaleQueued` prebacuje samo zastarjele |
| `anonymization/anonymization-request.service.spec.ts` (5) | erasure bez „četiri oka“ piše intent u transakciji; sa odobrenjem intent nastaje tek u `approve()`; `queue.add` se više ne poziva iz servisa |

**Integracija (pravi PostgreSQL, CI):** `export.integration.spec.ts` — poslije `create()` postoji `OutboxMessage` sa temom `privacy.export.build` i ključem `export:<id>`; `retention.integration.spec.ts` — `enqueue` ostavlja `QUEUED` red vidljiv u `listRuns`, intent u outboxu, drugi klik vraća isti red, a `runCategory({ runId })` izvršava baš taj red i ponovljena isporuka ga ne izvršava dvaput.

**Frontend:** `QUEUED` u `RetentionRunStatus`, neutralan bedž „U redu čekanja“ / „Queued“ sa hintom (`privacy.retention.runStatusHint.QUEUED`) na bs/en; `i18n:check` zelen.

## 4. Deploy i ponašanje

- **Bez migracije.** `OutboxMessage` i `RetentionRun` su već tu; `QUEUED` je nova vrijednost u koloni koja je već slobodan string.
- Poslovi koji su u redu u trenutku deploya i nemaju `retentionRunId` izvršavaju se kao i prije (red se pravi na startu), pa deploy ne ostavlja za sobom poslove koje nova verzija ne razumije.
- Ako je outbox začepljen (Redis nedostupan), zahtjevi se **ne gube**: `nudge()` samo prijavi grešku, red raste, a operator u listi vidi `QUEUED` koji poslije sat vremena prelazi u `FAILED` sa razlogom — nikad tiho ništa.
- Dead-letter intent ostaje u `OutboxMessage` sa greškom i `dedupeKey`-em, pa se može ponoviti ručno (ili resetom `nextAttemptAt`) bez pravljenja drugog zahtjeva.

## 5. Verifikacija

```
npx jest src/modules/privacy --maxWorkers=1        # 256 passed, 50 skipped (integracija bez baze)
npx eslint src/modules/privacy
NODE_OPTIONS=--max-old-space-size=4096 npx tsc -b
NODE_OPTIONS=--max-old-space-size=3072 npx nest build
npm run wiring:check && npm run test:integration-harness
cd frontend && npx tsc -b && npx vitest run src/components/privacy src/i18n && npm run i18n:check
```

Integracioni dokaz (outbox red + `QUEUED` retention run) ide u CI job `Backend PostgreSQL + Redis integration` nad migriranom bazom.
