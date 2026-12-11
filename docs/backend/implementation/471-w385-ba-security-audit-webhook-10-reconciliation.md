# W3.85 — `BA-security-audit-webhook-10`: status koji dokazuje do kojeg je događaja receiver kompletan

**Datum:** 2026-10-29
**Nalaz:** [`BA-security-audit-webhook-10`](../audits/10-security-audit-webhook.md#ba-security-audit-webhook-10--statuscounter-model-je-nedovoljan-za-reconciliation) (Status/counter model je nedovoljan za reconciliation, P3)
**Veze:** [`W3.22`](422-w322-ba-security-audit-webhook-01-durable-quarantine.md) (quarantine i skip range), [`W3.42`](448-w342-ba-security-audit-webhook-04-commit-safe-settle.md) (settle horizon), [`W3.43`](449-w343-ba-security-audit-webhook-05-state-lease.md) (lease i uvjetni `commitState`), [`W3.44`](450-w344-ba-security-audit-webhook-06-visible-tick-failures.md) (vidljiv kvar ticka), [`W3.45`](451-w345-ba-security-audit-webhook-07-key-entropy-rotation.md) (key epoch), [`W3.46`](452-w346-ba-security-audit-webhook-08-payload-budget-redaction.md) (budžet i redaction)
**Migracija:** `20280116120000_w385_audit_webhook_reconciliation` — osam aditivnih kolona na `SecurityAuditWebhookState` (`ADD COLUMN` uz `DEFAULT`/`NULL`, bez backfilla, bez `DROP`-a).

## 1. Defekt

Kartica je govorila `state: ok` čim je **posljednji POST** vratio 2xx. To ne dokazuje ništa o tome **šta receiver ima**:

```text
state: ok | sentTotal: 4312 | lastSuccessAt: 12:04:31Z | lastErrorCode: null
```

Tri stanja su izgledala identično: receiver je kompletan do posljednjeg događaja; receiver je kompletan do događaja od prije šest sati i nitko ne dostavlja; receiver je kompletan do događaja od prije šest sati, a worker je mrtav. Nijedno polje nije odgovaralo na jedino pitanje koje operater ima — **do kojeg je događaja receiver kompletan i je li worker još živ** — pa je odgovor tražio pristup bazi, čitanje cursorа i ručno brojanje redova. Uz to je uz sebe nosio URL i tajnu.

Audit je tražio konkretno: `backlog`, `last attempted/delivered event`, `destination/key epoch`, `drop range` i `worker heartbeat`, te acceptance: *operator može dokazati do kojeg je događaja receiver kompletan bez otkrivanja URL-a/tajne*.

## 2. Rješenje

### 2.1 `security-audit-webhook.reconciliation.ts` — pravila bez baze

Čist modul (samo `node:crypto`), pa se pravila testiraju bez Postgresa:

| izvoz | šta je |
| --- | --- |
| `destinationFingerprint(url)` | `sha256(url)` skraćen na **16 hex** znakova; `null` za prazan URL (ugašen izvoz nema odredište i ne izmišlja hash praznog stringa) |
| `foldCoverageDigest(previous, ids)` | `sha256(previous ?? 'genesis' : id : id …)` — **lančani** digest; prazan batch vraća prethodni, ne `null` |
| `heartbeatStaleness({ now, lastTickAt, intervalMinutes })` | `stale` kad je zadnji tick stariji od **tri intervala** (ili ga nema); negativna starost od pomaka sata se reže na `0` |
| `buildAuditWebhookReconciliation({ … })` | spaja pohranjene činjenice + dva brojanja u blok statusa |

`SecurityAuditWebhookReconciliation` nosi: `deliveredThrough` (`{ createdAt, id }` cursorа), `backlog` (`events`, `oldestAt`, `lagMinutes`), `heartbeat` (`at`, `ageMinutes`, `stale`, `outcome`), `lastAttempt` (`at`, `reached`), `coverage` (`digest`, `events`) i `destination` (`fingerprint`). Nijedno polje nije URL, tajna, payload ni sadržaj audita — a `lagMinutes` je izveden iz starosti najstarijeg nedostavljenog reda, ne iz njegovog sadržaja.

### 2.2 Šema: činjenice ticka uz cursor, u istom UPDATE-u

Osam kolona na `SecurityAuditWebhookState`:

| kolona | zašto |
| --- | --- |
| `lastTickAt`, `lastTickOutcome` | heartbeat: `delivered` / `idle` / `failed` / `disabled`; tick koji nije uspio **je** tick |
| `lastAttemptedAt`, `lastAttemptedCreatedAt`, `lastAttemptedId` | dokle je **pokušaj** stigao, i kad je pao — pokušaj se bilježi prije POST-a |
| `rangeDigest`, `rangeDigestEvents` | lančani digest izvezenih id-eva i njihov broj |
| `destinationFingerprint` | epoch odredišta na kojem je cursor izgrađen |

Sve je aditivno: `NULL`/`DEFAULT 0`, bez backfilla. Red zapisan prije migracije ostaje iskren — `heartbeat.at: null`, `stale: true` — što je i tačno: za taj period se heartbeat nije vodio.

`commitState` piše nove kolone u **istom** uvjetnom `UPDATE … WHERE lockOwner = $owner` kao cursor i brojače (W3.43), pa heartbeat, attempted cursor i digest ne mogu opisivati tick čiji je cursor odbačen kao stale.

### 2.3 Delivery: pokušaj se bilježi prije ishoda

`runOwnedTick` sada drži dva lokalna traga: `attemptedThrough` (cursor zadnjeg reda batcha, postavljen **prije** POST-a) i `exportedIds` (id-evi iz batcha koji je prošao). Delta na kraju ticka:

```ts
lastTickOutcome: failure !== null ? 'failed' : exportedIds.length > 0 ? 'delivered' : 'idle',
lastAttemptedReached: attemptedThrough,
rangeDigest: foldCoverageDigest(initial.rangeDigest, exportedIds),
rangeDigestIncrement: exportedIds.length,
destinationFingerprint: exportedIds.length > 0 ? destinationFingerprint(config.url) : undefined,
```

`recordTickFailure` piše `lastTickAt` + `lastTickOutcome: 'failed'` + `lastAttemptedAt`, jer bi inače heartbeat stao tačno kad je najpotrebniji. Ugašena grana piše `'disabled'`. Fingerprint se mijenja **samo kad je nešto zaista otišlo**, pa „preusmjeren receiver" ne izgleda kao epoch bez ijednog poslanog događaja.

### 2.4 Read side: dva brojanja, ne DB analiza

`SecurityAuditWebhookStatusService` dodaje dva jeftina upita nad `AuditLog` (`count` + `findFirst orderBy createdAt asc`) uz isti filter vrsta akcija koje store koristi za izvoz i uz `afterCursor` semantiku (`createdAt >` ili `createdAt = … AND id >`). Kartica zato ne traži tabelu: `backlog.events` i `lagMinutes` su u odgovoru API-ja.

## 3. Dokazi

| provjera | rezultat |
| --- | --- |
| `npx jest src/modules/security-audit-webhook` | **167 prošlo**, 22 skipped (integracijski, traže Postgres), 0 palo |
| novi `security-audit-webhook.reconciliation.spec.ts` | 11 testova: stabilnost i promjena fingerprinta, prazan URL → `null`, lančanje i redoslijed digestа, granica „tri intervala", prazan backlog → `lagMinutes: null`, red bez heartbeatа, zaustavljen worker uz `state: ok`, i test da serijalizovani blok **ne sadrži** `hooks.example.com` / `secret-path` / `whsec` |
| `security-audit-webhook.status-model.spec.ts` | +2 testa: cursor/backlog/heartbeat/coverage u jednom bloku; `state: ok` uz `stale: true` |
| `npx tsc --noEmit` | 0 novih grešaka (3 postojeće `TS2835` u nedirnutim specovima) |
| `npm run lint` | 0 error (13 postojećih warninga) |
| `npm run db:validate` / `db:migration-policy:check` | šema validna; **153** migracije, bez destruktivnog SQL-a |
| `node scripts/check-backend-findings.mjs` | 698/698 traceability, registar usklađen |
| `node scripts/check-docs-content.mjs` | OK (32 stranice) |

Dokazi iz ponašanja, ne iz imena polja:

1. **Zaustavljen worker**: tick koji ne piše ostavlja `lastTickAt` star → `heartbeat.stale: true` uz `state: ok`. Test to tvrdi eksplicitno (starost 90 min, prag 3×1 min).
2. **Reconciliation bez sadržaja**: test serijalizuje blok i traži odsustvo URL-a, putanje i prefiksa tajne — acceptance iz audita je time provjerljiv, a ne izjava.
3. **Preskočen događaj je vidljiv**: `foldCoverageDigest` se mijenja sa svakim izvezenim id-em i sa redoslijedom; receiver koji izračuna isti niz dobija isti digest, a onaj koji je preskočio jedan ne može ga dobiti.

## 4. Migracija, rollback i kompatibilnost

- Migracija je aditivna: osam `ADD COLUMN`, jedan `NOT NULL DEFAULT 0` (`rangeDigestEvents`), ostalo `NULL`. Nema backfilla i nema čitanja starih redova.
- Rollback šeme vraća staru karticu: polja `reconciliation` tada prijavljuju `null` + `stale: true`, što je iskrenije od starog `ok`.
- Stari klijenti: `reconciliation` dolazi kao **novo** polje odgovora; postojeća polja (`state`, `sentTotal`, `quarantine`, `key`) nisu mijenjana ni uklonjena.

## 5. Acceptance

| zahtjev audita | gdje je ispunjen |
| --- | --- |
| `backlog` | `backlog.events` / `oldestAt` / `lagMinutes` (§2.4) |
| `last attempted/delivered event` | `deliveredThrough` (cursor) i `lastAttempt.reached` (§2.3) |
| `worker heartbeat` | `heartbeat.at/ageMinutes/stale/outcome` uz tri intervala kao prag (§2.1) |
| `destination/key epoch` | `destination.fingerprint` (epoch odredišta) + postojeći `key.id/rotatedAt/rotations` (W3.45) |
| `drop range` | postojeći quarantine blok (W3.22) uz `lagMinutes` kao kvantifikaciju zaostajanja |
| „bez otkrivanja URL-a/tajne" | test u §3.2; modul nema polje za URL, tajnu ni sadržaj |

## 6. Šta ovaj paket ne tvrdi

- **Ne** tvrdi da je digest potpis receivera: to je digest **naše** strane izvora; receiver ga mora sam izračunati nad onim što je primio da bi ga uporedio. Runbook je u §5, automatska provjera na receiveru nije dio ovog paketa.
- **Ne** rješava `BA-security-audit-webhook-11` (`INTEGER` kumulativni brojači → `BIGINT`/window counters); `rangeDigestEvents` je namjerno `INTEGER` uz iste granice, a migracija na `BIGINT` ostaje sljedeći paket (`W3.86`).
- **Ne** dodaje retry ni mijenja semantiku dropa: paket samo čini stanje **dokazivim**, ne mijenja delivery odluke.
