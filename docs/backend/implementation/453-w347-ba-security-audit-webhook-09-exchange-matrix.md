# W3.47 — `BA-security-audit-webhook-09`: matrica razmjene nad pravom bazom

**Datum:** 2027-01-11
**Nalaz:** [`BA-security-audit-webhook-09`](../audits/10-security-audit-webhook.md#ba-security-audit-webhook-09--nema-storage-backed-end-to-endconcurrency-dokaza) (nema storage-backed end-to-end/concurrency dokaza, P2)
**Veze:** [`W3.22`](419-w322-ba-security-audit-webhook-01-quarantine-replay.md), [`W3.42`](448-w342-ba-security-audit-webhook-04-commit-safe-settle.md), [`W3.43`](449-w343-ba-security-audit-webhook-05-state-lease.md), [`W3.44`](450-w344-ba-security-audit-webhook-06-visible-tick-failures.md), [`W3.45`](451-w345-ba-security-audit-webhook-07-key-entropy-rotation.md), [`W3.46`](452-w346-ba-security-audit-webhook-08-payload-budget-redaction.md)
**Migracija:** **ne** — paket ne mijenja ni shemu ni produkcijski kod.

## 1. Defekt

Sve do sada su garancije izvoza bile dokazane **pojedinačno**: čisti helperi, lažni store, lažni poster. Nijedan test nije pokrenuo `SecurityAuditWebhookPrismaStore`, `SecurityAuditWebhookDelivery` i stvarni transport **zajedno** nad Postgresom, pa nisu bile izvršno dokazane stvari koje operator stvarno traži:

- da li se kursor zaista commit-uje **poslije** odgovora primaoca i **iza** poslanih redova;
- šta se dešava kad dva workera tickuju u istoj sekundi, ili kad worker umre držeći red stanja;
- da li neuspjeh (timeout, DNS) zaista **zadržava** kursor, a give-up zaista ostavlja **durable** raspon koji se poslije replaya;
- da li odbijeni payload (W3.46) ostavlja raspon od jednog reda i da li tok nastavlja;
- da li primalac može **verifikovati** potpis ključem koji batch imenuje, i da li rotacija (W3.45) padne na prethodni ključ tačno jednom;
- koliko košta pad između „primalac je prihvatio“ i „kursor je upisan“.

## 2. Rješenje: jedna matrica, stvarni adapteri, kontrolisani primalac

`security-audit-webhook.matrix.integration.spec.ts` (registrovan u `run-isolated-integration.mjs`, pa dobija **svoju** bazu):

- **stvarni** `SecurityAuditWebhookPrismaStore`, **stvarni** `SecurityAuditWebhookDelivery`, **stvarni** `createAuditWebhookPoster` (samo `resolve`/`request` su zamijenjeni — to je primalac);
- svaki test počinje od prazne karantine, praznog reda stanja i svog audit slice-a; `activeKeyId` je unaprijed upisan, pa tick ne piše `key_rotated` red u tok koji sljedeći test skenira;
- jedan `now` za cijeli suite i redovi 600–900 s stari, pa settle nikad nije slučajan.

| test | garancija |
|---|---|
| `sends the backlog end to end and commits the cursor only behind it` | 3 reda → jedan potpisan body sa tačno ta 3 id-a; kursor = zadnji poslani red; `sentTotal`, `lockOwner = NULL`; `buildAuditWebhookStatus` iz istog reda kaže `ok` i nosi `key.id` |
| `lets exactly one of two parallel ticks send, and takes over a dead lease` | dva `runTick` u `Promise.all` → jedan `sent`, jedan `busy`, **jedan** POST; poslije toga mrtav `lockOwner` sa isteklim lease-om se preuzima i novi red ide |
| `keeps the cursor on a timeout and moves it after the endpoint recovers` | `TIMEOUT` i `DNS_FAILED` → `failedTotal`, `pendingSince`, `lastErrorCode`, kursor **ne** prelazi ni jedan red; oporavak šalje oba reda i čisti `lastErrorCode` |
| `quarantines the give-up range, then replays it after recovery` | 25 h streak → `dropped: 2`, dead-letter red `GIVE_UP`/`PENDING`/`eventCount 2`; zdrav tick ga replaya → `REPLAYED`, `replayedEvents 2`, `missingEvents 0` |
| `refuses a poison row and an oversized row, and keeps exporting around them` | nepoznata akcija i 9 KB metadata → dva `PAYLOAD_REJECTED` raspona (`PAYLOAD_SCHEMA_UNKNOWN`, `PAYLOAD_TOO_LARGE`), zdravi redovi isporučeni, `failedTotal = 0`, kursor iza svega |
| `sends a batch the receiver can verify with the key the batch names` | stvarni poster: `x-helpdesk-key-id` = `sha256(secret)[:16]`, `x-helpdesk-signature` = `sha256=HMAC(secret, "timestamp.body")` — ista provjera koju radi primalac |
| `falls back to the previous key once when the receiver rejects the new one` | primalac odbija novi ključ `401` → tačno dva POST-a (`B`, `A`) sa **istim** id-jevima; `activeKeyId = B`, `keyRotationsTotal` +1, audit red `key_rotated` sa `previousKeyId = A`, `graceKeyPresent: true` |
| `pays a crash between "accepted" and "cursor written" with a duplicate, never a loss` | `commitState` vraća `false` → `status: conflict`, kursor ostaje; sljedeći tick šalje **isti** id ponovo, kursor se pomjera — at-least-once, nikad gubitak (primalac dedupira po `event.id`) |

## 3. Dokaz

- `npx jest src/modules/security-audit-webhook`: **150 prošla / 172** (22 integraciona se lokalno preskaču; u CI-ju idu nad pravom bazom — `Backend PostgreSQL + Redis integration`).
- `node scripts/run-isolated-integration.test.mjs`: **25/25** (registracija speca je provjerena guardom).
- `nest build`, ESLint, `wiring:check`, `check-docs-content`, `check-backend-findings` zeleni.

## 4. Šta ovaj paket ne tvrdi

Ne uvodi Redis/BullMQ u spec: processor i scheduler imaju svoje unit testove, a ovdje se dokazuje **razmjena** (store ↔ delivery ↔ transport). Ne mijenja ni jednu produkcijsku liniju — ako matrica padne, pad je u postojećem kodu ili u bazi, ne u novom sloju.
