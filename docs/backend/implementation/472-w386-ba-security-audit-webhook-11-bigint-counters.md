# W3.86 — `BA-security-audit-webhook-11`: brojači bez plafona (BIGINT + decimalni string)

**Datum:** 2026-10-29
**Nalaz:** [`BA-security-audit-webhook-11`](../audits/10-security-audit-webhook.md#ba-security-audit-webhook-11--integer-kumulativni-brojači-mogu-overflowati) (`INTEGER` kumulativni brojači mogu overflowati, P3)
**Veze:** [`W3.22`](422-w322-ba-security-audit-webhook-01-durable-quarantine.md) (quarantine brojači), [`W3.43`](449-w343-ba-security-audit-webhook-05-state-lease.md) (uvjetni `commitState`), [`W3.45`](451-w345-ba-security-audit-webhook-07-key-entropy-rotation.md) (key rotations), [`W3.85`](471-w385-ba-security-audit-webhook-10-reconciliation.md) (reconciliation blok i `coverage.events`)
**Migracija:** `20280117120000_w386_audit_webhook_bigint_counters` — `ALTER COLUMN … TYPE BIGINT` na osam kolona; bez `DROP`-a, bez `TRUNCATE`-a, bez backfilla.

## 1. Defekt

Osam kumulativnih brojača bilo je `INTEGER` (Prisma `Int`): `sentTotal`, `failedTotal`, `droppedTotal`, `quarantinedTotal`, `replayedTotal`, `expiredTotal`, `keyRotationsTotal`, `rangeDigestEvents`. Plafon je **2 147 483 647**, a posljedica nije „pogrešan broj u uglu" — nego **greška pri upisu**:

```text
Prisma: value out of range for type integer
→ uvjetni UPDATE state reda pada
→ cursor, heartbeat i digest iz tog ticka nikad se ne zapišu
→ izvoz stane, a status i dalje pokazuje zadnje uspješno stanje
```

Brojač čiji je jedini zadatak da bude tačan ne smije imati plafon. Acceptance iz audita tražio je tri stvari: **migracija čuva vrijednosti**, **veliki increment ne overflowa**, **status serializacija je stabilna**.

## 2. Rješenje

### 2.1 Šema: `BIGINT` na svih osam kolona

`ALTER COLUMN … TYPE BIGINT` je proširenje: nijedan red se ne čita ni ne prepisuje, nijedna vrijednost ne mijenja značenje, `USING` nije potreban (int4 → int8 je implicitni widening cast). `DEFAULT 0` ostaje kakav jest. Prag je sada **9 223 372 036 854 775 807**.

### 2.2 Upis: `increment` na bazi, delta po ticku ostaje `number`

`commitState` je i prije koristio `increment` (nikad read-modify-write), pa se mijenja samo tip:

```ts
const counters: Record<string, { increment: bigint }> = {};
if (delta.sent) counters.sentTotal = { increment: BigInt(delta.sent) };
```

`AuditWebhookStateDelta` namjerno **ostaje** `number`: delta jednog ticka je najviše nekoliko stotina događaja, a ne kumulativ. Veliki tip živi tamo gdje se vrijednost akumulira, ne tamo gdje se prenosi.

### 2.3 API: svaki kumulativni brojač je **decimalni string**

`BigInt` se ne može serijalizovati u JSON (`TypeError: Do not know how to serialize a BigInt`), a `Number()` na BIGINT-u tiho mijenja vrijednost iznad 2^53. Zato model vraća `AuditWebhookCounter = string`:

| polje | prije | sada |
| --- | --- | --- |
| `sentTotal`, `failedTotal`, `droppedTotal` | `number` | `"12"` |
| `quarantine.quarantinedTotal/replayedTotal/expiredTotal` | `number` | `"0"` |
| `key.rotations` | `number` | `"2"` |
| `reconciliation.coverage.events` (W3.85) | `number` | `"500"` |

Live brojevi (`quarantine.pending/expired`, `backlog.events`, `pendingMinutes`) ostaju `number`: njih ne akumulira baza, nego ih broji upit u trenutku čitanja, pa im je plafon broj redova, ne 2^31.

Frontend (`security-api.ts`, kartica) prima stringove i ispisuje ih kako jest; `Number()` se nad totalom ne poziva nigdje.

### 2.4 Usput nađeno u `W3.85`

Dok se tipovi sređivali pokazalo se da je `W3.85` greškom ubacio red-polja (`activeKeyId`, `keyRotatedAt`, `keyRotationsTotal`, `cursor*`, `last*`, `range*`, `destinationFingerprint`) i u **javni** tip `SecurityAuditWebhookQuarantine`. Bila su opcionalna, pa ih TypeScript nije prijavio, ali su zagadjivala ugovor kvaračkog bloka. Uklonjena su; red-polja žive samo u `AuditWebhookStatusStateRow`.

## 3. Dokazi

| provjera | rezultat |
| --- | --- |
| `npx jest src/modules/security-audit-webhook` | **179 prošlo / 0 palo**, 22 skipped (integracijski) |
| novi `security-audit-webhook.counters.spec.ts` | **12 testova**: 8× `it.each` tvrdi da je svaka kolona `BigInt` (i da nije `Int`) u `ops.prisma`, migracija tvrdi `ALTER COLUMN … TYPE BIGINT` za svih osam + odsustvo `DROP`/`TRUNCATE`/`DEFAULT`, a tri testa dokazuju da `2 147 483 648`, `9 007 199 254 740 993` i `9 223 372 036 854 775 807` izlaze **tačno** i da `JSON.stringify` ne zaokružuje (`9223372036854775808` se ne pojavljuje) |
| `npx jest src/modules/security` | 340 prošlo (kontroler vraća status nepromijenjen, sada sa stringovima) |
| `tsc --noEmit` (backend) | 0 novih grešaka |
| `tsc --noEmit` + `vitest` (frontend, kartica) | 0 grešaka, **10/10** |
| `db:validate` / `db:migration-policy:check` | šema validna; **154** migracije, bez destruktivnog SQL-a |
| **stvarni Postgres 17**: `Backend PostgreSQL + Redis integration` | **✓** na `6ad4f52` (dispatch `48967851530`, `backend_integration=force`): 130 izolovanih baza, `db:migrate:release` primijenio `ALTER COLUMN … TYPE BIGINT`, `prisma migrate status` čist, integracijske suite `security-audit-webhook.*.integration.spec.ts` zelene sa BIGINT tvrdnjama |
| findings / Val 3 | **698 — 459 zatvoreno / 239 otvoreno**; Val 3 **79/86** |

Ključni test je drugi: da je vrijednost iznad 2^53 samo „velika", JSON bi je tiho pretvorio u drugi broj. Test poredi **string na žici**, ne broj u memoriji — zato hvata upravo onu klasu greške koju nalaz opisuje.

## 4. Migracija i kompatibilnost

- Proširenje tipa je nepovratno u smislu povratka na `INTEGER` bez provjere opsega; rollback bi morao prvo dokazati da nijedna vrijednost nije iznad 2^31. To je i razlog zašto je migracija aditivna po smislu, a ne po sintaksi.
- Stari klijenti koji su čitali `sentTotal` kao broj dobijaju string. To je jedina promjena ugovora u paketu i namjerno je: alternativa je broj koji laže. Frontend je u istom paketu; nijedno drugo mjesto u repozitoriju ne čita te totalе.

## 5. Acceptance

| zahtjev audita | gdje je ispunjen |
| --- | --- |
| migracija čuva vrijednosti | `ALTER COLUMN … TYPE BIGINT`, bez backfilla (§2.1), guard test u §3 |
| veliki increment ne overflowa | `increment: BigInt(...)` na bazi (§2.2) + test sa `int8` maksimumom (§3) |
| status serializacija je stabilna | decimalni stringovi (§2.3); `JSON.stringify` test bez zaokruživanja (§3) |
