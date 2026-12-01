# W2.66 — `BA-security-11`: kvar ima korelaciju, klasu i metriku

**Datum:** 2026-12-03
**Nalaz:** [`BA-security-11`](../audits/09-security.md#ba-security-11--failure-observability-nema-korelacijumetriku) (P3, `security`)
**Veze:** [`W2.24`](../audits/09-security.md) (`BA-security-03`, durable privileged audit), [`W2.51`](390-w251-bulk-reset-durable-manifest.md) (`BA-security-07`, manifest bulk reseta), [`W2.65`](407-w265-ba-security-10-step-up-budget.md) (`BA-security-10`, isti metric kanal)

## 1. Nalaz

Audit: *bulk warning nema operation/request ID ni metric; rate-limit audit catch je potpuno nijem. Acceptance: injected kvar aktivira metriku/alert i može se pratiti do durable operacije/audit događaja.*

Dvije linije, obje neupotrebljive u incidentu:

```
bulk password reset: durable block failed for one account attempt=1 dead=false
rate limits: audit entry pending (durable intent)
```

Prva ne kaže **koji** run ni target (pa se ne može naći durable red), ni **koja** klasa kvara, ni koliki je backlog. Druga ne kaže **koju** promjenu ni **koga**, pa se ne može povezati s promjenom koja je oslabila zaštitu prijave. Nijedna se ne može pretvoriti u broj, pa nema ni alerta.

## 2. Korekcija

### 2.1 Strukturirani, ne-PII događaj

`security-observability.ts`:

- `securityEvent(event, fields)` → jedan JSON objekat; log shipper ga čuva verbatim, pa se broj izvodi iz loga bez drugog pipelinea.
- `securityFailureClasses` — zatvoren skup (`block-failed`, `block-exhausted`, `accelerator-failed`, `accelerator-exhausted`, `cache-invalidation-failed`, `audit-pending`, `audit-unavailable`). Alarm se veže na klasu, ne na prozu.
- `bulkResetFailureEvent({ failure, runId, targetId, attempt, terminal, backlog })`.
- `privilegedAuditEvent({ action, actorUserId, outcome })`.

Nema e-maila, imena ni kredencijala: samo identifikatori **durable redova** i brojači — log je lakše proširiti od baze.

### 2.2 Bulk reset: tri mjesta, tri klase

| Grana | Klasa | `terminal` |
| --- | --- | --- |
| blok transakcija pala (retry s backoffom) | `block-failed` | `false` |
| blok ostao bez pokušaja (dead letter) | `block-exhausted` | `true` |
| Redis akcelerator pao | `accelerator-failed` / `accelerator-exhausted` | po iscrpljenju |
| invalidacija keša pala poslije commitovanog bloka | `cache-invalidation-failed` | `false` |

`backlog` je broj targeta koje run nije završio (`PENDING`/`RUNNING`/`FAILED`) i čita se **samo na failure putu** — to je broj na koji ide alert: backlog raste uz ravnu stopu kvarova znači zaglavljen run, a ne flaky dependency. Ako se count ne može pročitati, polje je `-1` (dijagnostika nikad ne pretvara zabilježen kvar u bačenu grešku).

Svaki kvar se broji i kao metrika `bulk-reset-failures` i prikazuje na admin kartici sigurnosnih metrika — stopa pored dead-letter redova koji opisuju iste račune.

### 2.3 Rate-limit audit: korelacija umjesto „pending"

`SecurityRateLimitsService` sada piše `privileged-audit.degraded` sa `action: auth.rate_limits.changed`, `actorUserId`, klasom (`audit-pending`/`audit-unavailable`) i `durable` flagom. Alert ostaje onaj koji već postoji (`getPrivilegedAuditHealth`, W2.24) — sada zna **koja** promjena je u pitanju.

## 3. Dokaz

| Provjera | Rezultat |
| --- | --- |
| `security-observability.spec.ts` (nov) | **5** — parsirajući događaj; tačan skup polja (bez PII); `terminal` razlikuje retry od dead lettera; `pending`/`unavailable` se razlikuju po `durable`; klase su zatvoren skup |
| `bulk-password-reset.service.spec.ts` | +1 (**20**) — kvar bloka proizvodi `{"event":"bulk-password-reset.target-failure"...}` sa `runId` = `operationId`, `targetId`, `failure: block-failed`, `attempt: 1`, `terminal: false`, `backlog > 0`; payload **ne sadrži** account id; metrika `bulk-reset-failures` zabilježena |
| `security-rate-limits.service.spec.ts` | +2 (**11**) — `pending` i `unavailable` daju jedan strukturirani događaj sa akcijom, akterom, klasom i `durable` flagom |
| `login-security-metrics.service.spec.ts` | exhaustive lista eventova ažurirana (`bulk-reset-failures`), **5** |
| `jest security` | **149 → 162** ukupno u modulu, zeleno |
| frontend | kartica **10** (+ polje `bulk-reset-failures`), `i18n:check` zeleno (4760 ključa u oba jezika) |

## 4. Granica

- **Alert prag nije kod.** Repozitorij nema alerting runtime; ono što ovaj paket daje jest da prag **može** postojati: zatvorena klasa, `runId`/`targetId`, `terminal` i `backlog`, plus metrika koja se crta. Postavljanje praga (npr. „>5 `block-exhausted` u 10 min") pripada ops konfiguraciji, kao i za CAPTCHA/HIBP pragove.
- **`requestId` se ne dodaje.** HTTP request ID ne postoji kad kvar nastane u dispečeru ili resume putu (nema zahtjeva); `runId` je taj koji povezuje cijeli lanac — od manifesta do audita.
- **W2.66 je posljednji paket iz plana** (`W2.58`–`W2.66`). Red „Sigurnost" nema više otvorenih P3 nalaza iz ovog niza.
