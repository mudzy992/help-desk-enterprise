# W3.23 — `BA-security-audit-webhook-02`: uključivanje izvoza ne preskače prozor do prvog ciklusa

**Datum:** 2026-12-04
**Nalaz:** [`BA-security-audit-webhook-02`](../audits/10-security-audit-webhook.md#ba-security-audit-webhook-02--aktivacija-preskačuje-događaje-nastale-prije-prvog-ticka) (P1, `security-audit-webhook`)
**Veze:** audit 10 §5, §9 red 02; [`W3.22`](419-w322-ba-security-audit-webhook-01-quarantine-replay.md) (karantena i replay istog cursora), [`W3.21`](418-w321-ba-security-audit-webhook-03-egress-policy.md) (egress politika)

## 1. Nalaz

Prvi ciklus izvoza (`state.cursor === null`) tražio je `newestCursor(settledBefore)` — najnoviji stabilan red **u trenutku ciklusa** — i od njega počinjao budući izvoz. Dokumentacija je istovremeno obećavala „samo događaji zapisani nakon uključivanja". Dvije stvari nisu bile ista:

- između potvrde prekidača i prvog ciklusa prođe do jedan interval radnika (60 s) plus settle prozor;
- restart radnika prije prvog ciklusa pomjera taj trenutak još dalje.

Sve što je u tom prozoru zapisano — prijave, promjene MFA, rotacije tajni — nikada nije izvezeno, a izvoz je tvrdio da je počeo. To je isti oblik greške kao `-01`: cursor je predstavljao obrađenost koju nije bilo.

## 2. Odluka: watermark je sam red postavke

Trenutak uključivanja ne treba novo polje, novu tabelu ni transakciju preko dva agregata: postavka `enabled` je već red u `AppSetting`, a `updatedAt` tog reda je tačno trenutak u kojem je operatorova promjena **commitovana**. Zato:

| pitanje | odgovor |
| --- | --- |
| gdje watermark živi | `AppSetting.updatedAt` reda `private.security.auditWebhook.enabled` |
| kada nastaje | u istoj transakciji kao i vrijednost — nema prozora u kojem je uključeno bez watermarka |
| šta preživljava | restart radnika, restart aplikacije, više instanci: sve čitaju isti red |
| šta ga pomjera | samo nova promjena `enabled`; izmjena `url`/`secret`/`allowedTargets` ga **ne** dira (drugi redovi) |
| kada se koristi | samo kad je `state.cursor === null`, tj. za prvi izvoz nakon uključivanja |

`SecurityAuditWebhookConfig` dobija polje `enabledSince: Date | null`; loader ga popunjava iz istog `findUnique` poziva kojim već čita `enabled` (nula dodatnih upita u odnosu na ranije). Kad je prekidač isključen, polje je `null` — watermark ne postoji jer izvoz ne teče.

## 3. Tok prvog ciklusa

```
tick, cursor == null
  enabledSince != null  → anchor = enabledSince − 1 ms
  enabledSince == null  → anchor = now − settle            (staro ponašanje, dokumentovano)
  cursor = newestCursor(anchor) ?? epoch
  batch  = rows with (createdAt,id) > cursor, createdAt <= now − settle
```

Namjerno **jedan milisekund nazad**: red zapisan u istoj milisekundi kad i aktivacija se izvozi ponovo, a ne preskače. Duplikat prijemnik odbacuje po `events[].id` (isporuka je at-least-once), dok propušten sigurnosni događaj nema povratka.

`enabledSince == null` ostaje fallback za instalacije bez reda postavke (npr. ručno uključen izvoz kroz env u razvoju); tada važi staro sidro i to je jedini slučaj u kojem prozor do prvog ciklusa i dalje nije pokriven.

## 4. Granica: ponovno uključivanje

Dok je izvoz isključen, svaki ciklus parkira cursor na najnoviji stabilan red. Ponovno uključivanje zato može izvesti **najviše jedan interval** događaja iz perioda isključenosti (od posljednjeg isključenog ciklusa do ponovne promjene). To je namjerno ostavljeno tako: smjer greške je duplikat, ne gubitak, a „preskoči sve od zadnjeg ciklusa" bi zahtijevalo da isključeni ciklusi pišu watermark koji niko ne čita. Dokumentovano je u [`docs/ops/security-audit-webhook.md`](../../ops/security-audit-webhook.md).

## 5. Migracija

Nema. `AppSetting.updatedAt` postoji od prve šeme; nijedna kolona, indeks ni constraint nisu dodati, pa `20271204100000_w322_audit_webhook_dead_letter` ostaje posljednja migracija i deploy ne traži novu.

## 6. Dokaz

| nivo | fajl | šta pokriva |
| --- | --- | --- |
| unit | `security-audit-webhook.spec.ts` (25) | prozor aktivacije → prvi ciklus izvozi tačno događaje poslije watermarka i cursor staje na zadnji izvezeni; kasni ciklus + prazan state (restart) izvozi isti prozor; `enabledSince: null` pada na staro sidro; loader čita watermark iz reda postavke, ga nema kad je isključeno i kad red ne postoji |
| integracija | `security-audit-webhook.quarantine.integration.spec.ts` (PostgreSQL) | postavka upisana prije 120 s, redovi prije i poslije nje, prazan state → izvezeni su samo redovi poslije aktivacije, red prije nije |
| ručno | `docs/ops/security-audit-webhook.md` | obećanje „nakon uključivanja" sada odgovara kodu, uključujući granicu ponovnog uključivanja |

## 7. Šta ostaje otvoreno

- `-04` settle cursor (kasno commitovani redovi) — isti cursor, drugi uzrok.
- `-05` nema CAS/lock za paralelne cikluse — dva radnika mogu prvi izvoz pokrenuti dvaput; watermark to čini bezbjednijim (oba počinju s istog mjesta), ali dupla isporuka ostaje.
- `-07` entropy/rotacija tajne, `-08` byte/depth budget, `-09` storage dokaz, `-10`/`-11` status i brojači.
