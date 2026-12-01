# W2.58b — integracijski retry nikad nije stigao do Redisa: `:` u BullMQ job id-u

**Datum:** 2026-12-01
**Nalaz:** novi (nije u registru) — prijavio vlasnik iz workerskog loga
**Veze:** [`W2.58`/399](399-w258-ba-organizational-units-04-dn-case-identity.md) (PR u kojem je primijećeno), `integration-queue` (Val 7)

## 1. Šta je vlasnik vidio

```
WARN [IntegrationJobDispatchReconcilerService] integration_job_dispatch_reconcile_failed
     id=cmwuthutw005401pixu6r3nuh status=FAILED error=Error
```

Isti obrazac za više ID-jeva, ponavlja se svakih 15 minuta. Poruka ne kaže **zašto** (`error=Error` je samo `error.name`).

## 2. Uzrok: `Custom Id cannot contain :`

`Queue.add` u BullMQ validira custom id i odbija svaki koji sadrži dvotočku (`bullmq/dist/cjs/classes/job.js`:
`throw new Error('Custom Id cannot contain :')`). Oba retry puta su gradila id kao `${id}:${attempts}`:

| Mjesto | Kod prije | Posljedica |
| --- | --- | --- |
| `handle-integration-job-failure.ts` | `jobId: \`${input.job.id}:${input.job.attempts}\`` | svaki planirani retry padne **prije** Redisa; red u bazi ostaje `FAILED` sa `nextRetryAt` |
| `integration-job-dispatch-reconciler.service.ts` | `jobId = status === FAILED ? \`${job.id}:${job.attempts}\` : job.id` | svaki sweep ponudi isti red, opet padne → **ista warning poruka zauvijek** |

Dakle to nije kozmetika: **integracijski poslovi se uopšte nisu automatski retry-jali**. Svaki `FAILED` red je
bio trajno zaglavljen, a jedini trag bila je jedna warning linija po redu po sweepu.

Postojeći testovi su to *propustili jer su pinovali grešku*: `integration-job-dispatch-reconciler.service.spec.ts`
je tvrdio `jobId: 'failed-1:3'`, a `handle-integration-job-failure.spec.ts` `jobId: 'job-1:1'`. Fake queue prima
sve, pa je pogrešan format izgledao kao ugovor.

## 3. Korekcija

Novi modul `integration-queue-job-id.ts` je jedini izvor id-ja za oba puta:

```ts
pendingIntegrationQueueJobId(id)            // PENDING: id je identitet iz ledgera
failedIntegrationQueueJobId(id, attempts)   // FAILED:  `${id}-r${attempts}`
integrationQueueJobIdFor({ id, attempts, status })
isAcceptedByBullMqAsJobId(jobId)            // pravilo koje BullMQ primjenjuje
```

Semantika je nepromijenjena: jedan logički pokušaj ima **stabilan** id (izgubljeni `add` ack se smije ponoviti),
sljedeći pokušaj dobija novi. Mijenja se samo separator, jer dvotočka nije dozvoljena.

Uz to, warning sada nosi i razlog: `error=<name> message=<prvih 200 znakova, bez novih redova>`. Bez toga bi
sljedeći sličan kvar opet izgledao kao „Error".

## 4. Dokaz

| Provjera | Rezultat |
| --- | --- |
| `integration-queue-job-id.spec.ts` (nov) | **4 testa**: nijedan generisani id ne pada na BullMQ pravilu, stabilan po pokušaju, `PENDING` = `id`, `FAILED` = `id-r<n>` |
| `jest src/modules/integration-queue` | **20 suite / 120 testova** prolazi (3 integracijska se lokalno preskaču) |
| `npm run build` + `eslint` (modul) | ✓ |

Ažurirani testovi koji su pinovali stari format: `integration-job-dispatch-reconciler.service.spec.ts`,
`handle-integration-job-failure.spec.ts`, `integration-queue.processor.spec.ts`,
`integration-job-dispatch-recovery.integration.spec.ts`, `integration-job-edge-event-delivery.integration.spec.ts`.

## 5. Šta ovo mijenja u ponašanju (i šta vlasnik treba da očekuje)

- Warning `integration_job_dispatch_reconcile_failed ... cannot contain :` **nestaje** jer enqueue više ne pada.
- Postojeći `FAILED` redovi postaju **stvarno dispatchable**: svaki sweep će ih ponuditi, sa `delay`-em koji
  određuje `nextRetryAt`. To je namjera retry politike, ne novi šum — ali znači da će ti poslovi sada zaista
  pokušati ponovo (i pasti sa stvarnom greškom provajdera ako je uzrok ostao).
- Ako neki od tih poslova **ne treba** ponavljati (nepoznat side effect), terminalno stanje je `DLQ` — ono nije u
  `listDispatchablePage` (koji gleda samo `PENDING` i `FAILED`), a `integration-job-dlq-retention` ga kasnije čisti.
  Za `EMAIL` poslove provjeri i email ledger (`scheduleEmailDeliveryRetry`), da ne ostane „due" zapis.

## 6. Granica

- Lokalno nije bilo Redisa, pa je dokaz na nivou jedinica (generator id-ja + svi pozivaoci); ponašanje prema
  pravom BullMQ-u pokriva CI integracijski posao.
- Popravka ne dira retry **politiku** (broj pokušaja, backoff, DLQ granicu) — samo put do Redisa.

## 7. Reference

- Kod: `backend/src/modules/integration-queue/integration-queue-job-id.ts`,
  `integration-job-dispatch-reconciler.service.ts`, `handle-integration-job-failure.ts`
- BullMQ pravilo: `node_modules/bullmq/dist/cjs/classes/job.js` (`Custom Id cannot contain :`)
