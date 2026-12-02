# W3.22 — `BA-security-audit-webhook-01`: preskočeni raspon se pamti, ne briše

**Datum:** 2026-12-04
**Nalaz:** [`BA-security-audit-webhook-01`](../audits/10-security-audit-webhook.md#ba-security-audit-webhook-01--24h-failure-nepovratno-odbacuje-sigurnosni-backlog) (P1, `security-audit-webhook`)
**Veze:** audit 10 §5, §9 red 01; [`W3.21`](418-w321-ba-security-audit-webhook-03-egress-policy.md) (egress politika), [`W3.19`](416-w319-ba-clog-03-recorder-invariants.md) (recorder koji ne piše ništa kad odbije)

## 1. Nalaz

`runTick` je nakon `securityAuditWebhookGiveUpMilliseconds` (24 h) radio tri stvari: prebrojao je čekajuće redove, pomjerio cursor na najnoviji i dodao broj u `droppedTotal`. Nakon toga o tim događajima nije postojao **nijedan** zapis — ni payload, ni raspon, ni razlog. Sigurnosni journal je tiho gubio dio svog vanjskog toka, a operator je vidio samo brojač koji raste.

Give-up je bio zamišljen kao retention, ali se ponašao kao delivery: cursor je tvrdio „sve prije ovoga je obrađeno", a nije bilo istina.

## 2. Odluka: karantena raspona, ne kopija payloada

Preskočeni raspon se zapisuje u novu tabelu `SecurityAuditWebhookDeadLetter`:

| polje | zašto |
| --- | --- |
| `rangeKey` (`<fromId>..<toId>`, unique) | prirodni ključ; tick koji padne između upisa i pomjeranja cursora ne može isti raspon upisati dvaput |
| `fromCreatedAt`/`fromId`, `toCreatedAt`/`toId` | tačne granice cursora — raspon je moguće ponovo pročitati |
| `eventCount`, `firstEventId`, `lastEventId` | koliko je događaja preskočeno i koji su prvi/zadnji |
| `reason`, `lastErrorCode` | zašto (`GIVE_UP`) i koja je greška dovela do toga |
| `expiresAt` | **eksplicitna** retention granica: 30 dana |
| `state`, `replayedAt`, `replayedEvents`, `missingEvents`, `replayAttempts` | završetak: isporučeno ili dokumentovano izgubljeno |

**Payload se ne kopira.** Audit redovi su immutable i ostaju u `AuditLog`; raspon ih ima tačno. Kopiranje istog sigurnosnog sadržaja u drugu tabelu bi udvostručilo površinu bez nove garancije — a retention karantene je time vezana za retention audit tabele, što se i kaže naglas (§5).

## 3. Tok

```text
tick (prijemnik pada)
  └─ 24 h streak → quarantineRange(...)          ← upis PRIJE pomjeranja cursora
  └─ cursor → newest, quarantinedTotal + 1
tick (prijemnik radi)
  └─ novi događaji se šalju normalno
  └─ replayQuarantine: do 2 raspona/tick, najstariji prvi
       ├─ uspjeh → REPLAYED (replayedEvents = eventCount)
       ├─ neuspjeh → PENDING, replayAttempts + 1, replay se zaustavlja
       └─ istekao / redovi nestali → EXPIRED (missingEvents)
```

Redoslijed upisa i pomjeranja cursora je namjeran: prekid između njih ostavlja **ili** stari cursor (tick ponavlja) **ili** karantenu za raspon koji sljedeći tick neće ponovo poslati — nikad tihi preskok.

Replay se izvršava samo u **zdravom** ticku (`failure === null`), pa se mrtav prijemnik ne bombarduje dvaput po ticku. Ograničenje na 2 raspona po ticku drži tick predvidivim; veći backlog se drenira kroz nekoliko tickova.

## 4. Zašto automatski replay, a ne operatorska komanda

Audit traži „operator replay". Odabrano je **automatsko** ponovno slanje uz vidljiv status i alarm, iz istog razloga zbog kojeg W3.20 nije odbio red: ručna radnja za nešto što mašina može sama uraditi pretvara oporavak u obavezu koju neko mora da se sjeti.

Ono što operator ipak mora vidjeti je nemoguće — zato:

- status model nosi `quarantine.pending`, `quarantine.expired` i trajne brojače;
- alarm `security.auditWebhook.stalled` je **UPOZORENJE** dok nešto čeka (i kad je isporuka zdrava — preskočeni podaci nisu zdravi) i **KRITIČNO** kad nešto istekne;
- log linije `security_audit_webhook_replayed=<n>` i `security_audit_webhook_quarantine_expired=<n>` nose samo brojeve.

## 5. Retention i granica

- Karantena se čuva **30 dana** (`securityAuditWebhookQuarantineRetentionMilliseconds`); to je jedina retention politika koju ovaj paket uvodi i ona je eksplicitna konstanta, ne slučajni rok.
- Ako audit retention ukloni redove prije replay-a, raspon postaje `EXPIRED` sa `missingEvents` — jaz je **prijavljen**, ne prećutan. Retention same audit tabele je zaseban nalaz (`BA-clog-12` / audit 6), i ova tabela ga ne zamjenjuje.
- Replay stiže **poslije** novijih događaja; svaki događaj nosi `createdAt`, pa prijemnik slaže po vremenu događaja. Documented u `docs/ops/security-audit-webhook.md`.
- Paralelni tickovi (`BA-security-audit-webhook-05`) ostaju otvoreni: `rangeKey` štiti od duplog upisa raspona, ali CAS na state redu nije dio ovog paketa.

## 6. Migracija

`20271204100000_w322_audit_webhook_dead_letter` — aditivna: `CREATE TYPE`, tri nove kolone sa `DEFAULT 0`, nova tabela sa indeksima i `CHECK ... NOT VALID` (eventCount > 0, replayAttempts ≥ 0, brojači ≥ 0). Nijedan postojeći red se ne prepisuje, pa instalacija nastavlja raditi sa praznom karantenom. Sentinel `expectedSchemaMigration` je pomjeren na tu migraciju.

## 7. Dokaz

| spec | šta dokazuje |
| --- | --- |
| `security-audit-webhook.spec.ts` (+5) | give-up upisuje raspon sa granicama i `expiresAt`; replay poslije oporavka šalje **originalne** događaje i označava `REPLAYED`; neuspješan replay ostavlja `PENDING` uz `replayAttempts`; istekao raspon → `EXPIRED` bez slanja; raspon bez audit redova → `EXPIRED` sa `missingEvents` |
| `security-audit-webhook.status-model.spec.ts` (+2) | karantena je vlastita činjenica u statusu (`state: 'ok'` + `quarantine.pending: 2`) |
| `security-audit-webhook.quarantine.integration.spec.ts` (nov, PostgreSQL) | `rangeKey` idempotencija; give-up u stvarnoj bazi ostavlja red i pomjera cursor; replay označava `REPLAYED` i prijemnik dobija originalne `id`-jeve; `countQuarantine` za status i alarm |
| `evaluate-ops-signals.spec.ts` (+2) | UPOZORENJE dok raspon čeka, KRITIČNO kad istekne, tišina kad se karantena ne može pročitati |

Ukupno `jest src/modules` **1008 suite / 6305 testa**, `jest src/common` **51 / 313** — zeleno; `db:migration-policy:check` 137 migracija.

## 8. Granica

- **CAS/lease za paralelne tickove** → `BA-security-audit-webhook-05`.
- **Settle cursor i kasno commitovani redovi** → `-04`.
- **Aktivacija i watermark** → `-02`.
- **Entropy/rotacija tajne** → `-07`; **byte budget batcha** → `-08`.
- **Ručni replay endpoint** nije uveden; dokumentovana odluka je automatski replay + alarm (§4).
