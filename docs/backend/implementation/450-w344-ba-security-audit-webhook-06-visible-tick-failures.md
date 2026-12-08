# W3.44 — `BA-security-audit-webhook-06`: kvar koji se vidi

**Datum:** 2027-01-08
**Nalaz:** [`BA-security-audit-webhook-06`](../audits/10-security-audit-webhook.md#ba-security-audit-webhook-06--processor-skiva-infrastrukturni-kvar-od-bullmqstatusa) (processor skriva infrastrukturni kvar od BullMQ/statusa, P2)
**Veze:** [`W3.22`](419-w322-ba-security-audit-webhook-01-quarantine-replay.md) (alarm na zastoj — isti signal koji sada pokriva i kvar ticka), [`W3.43`](449-w343-ba-security-audit-webhook-05-state-lease.md) (lease — kvar se upisuje dok ga tick još drži), [`W3.42`](448-w342-ba-security-audit-webhook-04-commit-safe-settle.md) (settle)
**Migracija:** **ne** — kvar se upisuje u postojeće kolone stanja.

## 1. Defekt

`SecurityAuditWebhookProcessor.process` je hvatao svaku grešku, logovao je i **resolveao**. Worker je ostajao živ, ali i sve ostalo je ostajalo tiho:

1. **BullMQ nije vidio neuspjeh** — `attempts`, backoff i failed retention su bili zaobiđeni; job je uvijek izgledao uspješan, pa ga operator nije mogao naći u failed setu;
2. **stanje se nije mijenjalo** — `failedTotal`, `pendingSince` i `lastErrorCode` ostajali su kakvi su bili, pa je status kartica govorila `ok` dok izvoz ne radi;
3. **alarm nije imao šta vidjeti** — `auditWebhookStalled` se pali na `pendingSince`, a njega niko nije postavljao.

Kvar u čitanju postavki ili u bazi stanja mogao je trajati danima, dok jedini trag ostane linija u logu.

## 2. Rješenje: klasifikuj, upiši, propusti dalje

### 2.1 Kodovi

`security-audit-webhook.tick-error.ts` uvodi tri stabilna koda:

| kod | značenje |
|---|---|
| `TICK_SETTINGS_ERROR` | postavke izvoza (URL, tajna, allowed targets) nisu mogle biti pročitane |
| `TICK_STATE_DB_ERROR` | red stanja / audit tabele nisu dostupni (Prisma greška ili `P####`) |
| `TICK_UNEXPECTED` | bug, ne ispad — ali i dalje **neuspješan job**, ne linija u logu |

Isti kod ide u log, u `lastErrorCode` i u test — jedan jezik za jedan kvar.

### 2.2 Upis dok tick još drži lease

W3.43 je dao ticku vlasništvo nad redom stanja; zato kvar može biti **durable** bez ijedne nove kolone:

```ts
commitState(owner, {
  pendingSince: initial.pendingSince ?? now,   // početak streak-a, ne svaki tick
  failed: 1,                                    // inkrement
  lastErrorCode: code,
})
```

To su tačno polja koja čitaju status kartica (`state: 'failing'`, `lastErrorCode`, `failedTotal`) i postojeći alarm `auditWebhookStalled`. Novi alarm nije trebao: infrastrukturni kvar izvoza **jest** zastoj izvoza.

Upis je best-effort i namjerno ne može zamaskirati original: ako i on padne, loguje se `security_audit_webhook_tick_failure_not_recorded` i originalna greška ide dalje.

### 2.3 Rethrow — job je neuspješan, worker nije

`process()` sada loguje kod i **baca dalje**. NestJS BullMQ to pretvara u failed job: retry po `attempts`/backoff, failed retention, vidljivost operatoru. Worker ne pada.

Raspored je zato promijenjen sa `attempts: 1` na **`attempts: 3`, backoff 5 s**: kratki ispad baze se premosti bez čekanja sljedeće minute. Retry je siguran jer kursor i lease garantuju da tick koji je već commitovao neće ponoviti posao.

### 2.4 Kad je baza ta koja je pala

Ako red stanja nije čitljiv, nema gdje upisati kvar — i to je jedini slučaj u kojem izvoz ne može sam sebe prijaviti. Tada vrijede dvije stvari koje ne zavise od te baze: **failed job** (BullMQ) i **ops-health database probe**, koji radi iz druge konekcije i diže sopstveni alarm. Dva alarma, dva uzroka, nijedna tiha rupa.

## 3. Dokaz

| test | šta dokazuje |
|---|---|
| `security-audit-webhook.tick-error.spec.ts` **5** | kod se čuva; Prisma ime i `P####` → `TICK_STATE_DB_ERROR`; `E1001` **nije** Prisma; sve ostalo `TICK_UNEXPECTED`; wrap čuva `cause` |
| `security-audit-webhook.processor.spec.ts` **2** | `process()` **rejectuje** (job failed) uz kod u logu; zdrav tick resolveuje (poslani batch se ne ponavlja) |
| `records a settings failure and still fails the tick` | `TICK_SETTINGS_ERROR` u stanju: `failedTotal +1`, `pendingSince = now`, kursor netaknut, lease pušten |
| `records a state-database failure that happens after the lease` | `P1001` → `TICK_STATE_DB_ERROR`, durable upisan |
| `fails without writing anything when the state row cannot be read at all` | nula upisa, greška ipak izlazi |
| `does not lose the original failure when the state write also fails` | originalni kod preživi pad upisa, lease pušten |
| `records an infrastructure failure durably and releases the lease` (integracija, PostgreSQL) | stvarni store sa `openTransactions` koja baca: red stanja ima `lastErrorCode`, `failedTotal = 1`, `pendingSince`, `lockOwner = NULL`; nijedan POST nije otišao |

Ukupno u modulu: **114 testova prolazi** (`npx jest src/modules/security-audit-webhook`), uz 9 integracionih koji se lokalno preskaču (nema PostgreSQL-a) a u CI-ju se izvršavaju nad pravom bazom.

## 4. Šta ovaj paket ne tvrdi

Ne uvodi novi alarmni kanal i ne mijenja pragove: `auditWebhookWarnAfterMinutes`/`criticalAfterMinutes` ostaju isti, a infrastrukturni kvar ulazi u isti streak kao i neuspješna dostava. Razlika je u `lastErrorCode`-u — kartica i e-mail kažu `TICK_*` umjesto `HTTP_503`, pa operator zna da li popravlja endpoint ili bazu.
