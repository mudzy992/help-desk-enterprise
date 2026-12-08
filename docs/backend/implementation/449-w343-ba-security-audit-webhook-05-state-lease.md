# W3.43 — `BA-security-audit-webhook-05`: jedan tick, jedan vlasnik

**Datum:** 2027-01-08
**Nalaz:** [`BA-security-audit-webhook-05`](../audits/10-security-audit-webhook.md#ba-security-audit-webhook-05--state-nema-caslock-za-paralelne-tickove) (state nema CAS/lock za paralelne tickove, P2)
**Veze:** [`W3.22`](419-w322-ba-security-audit-webhook-01-quarantine-replay.md) (karantena — ono što gubitak kursora može tiho preskočiti), [`W3.23`](420-w323-ba-security-audit-webhook-02-activation-watermark.md) (watermark), [`W3.42`](448-w342-ba-security-audit-webhook-04-commit-safe-settle.md) (granica settle-a — isti tick, druga invarijanta)
**Migracija:** **da** — `20280108120000_w343_webhook_state_lease` (add-only: dvije nullable kolone; `prisma migrate deploy`).

## 1. Defekt

Tick je bio `loadState()` → posao → `saveState(cijelo stanje)`. Između čitanja i upisa nije bilo ničega. BullMQ lock je zaštita **reda**, ne invarijanta **baze**: stalled job kome je lock istekao, ručni `queue.add`, ili dva workera poslije particije — svi proizvode dva ticka koja su pročitala isti kursor i vratila ga.

Posljedice su tihe i konkretne:

1. **izgubljen brojač** — oba su izračunala `sentTotal + n` iz iste osnove, sporiji upis briše tuđi inkrement;
2. **kursor unazad** — tick koji je završio ranije upiše stariji kursor poslije novijeg; isti range se šalje ponovo, a u kombinaciji sa give-up karantenom jedan range može biti i preskočen;
3. **izgubljen `pendingSince`** — jedan tick ga postavi, drugi sa zastarjelim stanjem ga obriše, pa failure streak nigdje ne postoji i give-up nikad ne opali.

## 2. Rješenje: lease na redu stanja

Dvije nullable kolone na `SecurityAuditWebhookState`:

| kolona | značenje |
|---|---|
| `lockOwner` | koji tick drži red (UUID po ticku) |
| `lockUntil` | do kada; istekli lease pušta sljedeći tick unutra |

**Preuzimanje je jedan uslovni UPDATE** — provjera i prisvajanje su ista naredba, pa nema prozora u kojem dva ticka mogu oba pobijediti:

```sql
UPDATE "SecurityAuditWebhookState"
   SET "lockOwner" = $owner, "lockUntil" = $now + 10 min
 WHERE id = 'default'
   AND ("lockOwner" IS NULL OR "lockUntil" IS NULL OR "lockUntil" <= $now)
```

**Upis je uslovljen vlasništvom.** Sav state ide kroz `commitState(owner, delta)`, a `WHERE lockOwner = $owner` je invarijanta: tick koji je zastao duže od TTL-a više nije vlasnik, njegov UPDATE ne pogodi nijedan red, i on vraća `conflict` umjesto da upiše zastarjele brojeve.

**Brojači su inkrementi, ne apsolutne vrijednosti** — `SET sentTotal = sentTotal + n`. Čak i ako se vrijednost promijeni pod nama, ništa se ne gubi; delta sadrži samo ono što je tick zaista uradio.

**Kursor ide samo naprijed** (`advanceAuditWebhookCursor`): stariji kandidat gubi, pa ni tick koji se probudio poslije TTL-a ne može vratiti kursor na mjesto koje je već pređeno.

**TTL je 10 minuta** i to je namjerno veliko: jedan tick je najviše `maxBatchesPerTick` (10) POST-ova po 5 s timeout-a plus dva replay range-a — lease ističe samo kad je proces zaista otišao (crash, deploy, particija), a tada i treba da istekne.

**Puštanje** je u `finally`: `releaseLease(owner)` briše `lockOwner`/`lockUntil` samo ako je vlasnik još naš, pa ni zakasnjeli tick ne može otključati tuđi.

## 3. Nova stanja ticka

`AuditWebhookRoundResult` dobija dvije vrijednosti, obje bez ijednog upisa:

- `busy` — drugi tick drži red; ovaj nije ni čitao stanje (osim `loadState`, koji red samo osigura da postoji);
- `conflict` — lease je izgubljen tokom rada; rezultat se **odbacuje**, jer je po definiciji zastario. Redovi su možda otišli na endpoint, ali kursor i brojači nisu upisani — sljedeći tick ih ponovo pošalje, a receiver dedupira po `event.id` (ugovor iz `security-audit-webhook.constants.ts`).

Zato `commitState` nikad ne baca na `false` u tišini: delivery loguje `security_audit_webhook_state_conflict`.

## 4. Dokaz

| test | šta dokazuje |
|---|---|
| `security-audit-webhook.lease.spec.ts` **8** | lease slobodan/zauzet/istekao (uključujući `lockUntil = null` kao „slobodan", da pokvaren upis ne blokira izvoz), TTL stamp, kursor naprijed i tie-break po `id`, prazna delta |
| `does nothing at all when another tick holds the lease` | `busy`, **nula** POST-ova, **nula** upisa, tuđi lease netaknut |
| `takes over a lease whose TTL has run out` | istekli lease se preuzima i na kraju ticka pušta |
| `drops the result of a tick that lost the lease while it worked` | `conflict`: redovi su poslani, ali kursor i `sentTotal` ostaju netaknuti |
| `adds the counters of two sequential ticks instead of overwriting them` | inkrementi se sabiraju, kursor je zadnji izvezeni red |
| `never moves the cursor backwards when the rows it pointed at are gone` | retencija obriše redove ispred kursora → „newest settled" je `null`; stari kod bi vratio kursor na epoch, novi ga zadržava |
| `lets exactly one of two parallel ticks send (W3.43)` (integracija, PostgreSQL) | prvi tick drži lease dok mu je POST u toku, drugi vraća `busy` i ne šalje ništa; poslije prvog: `sentTotal = 3`, kursor na zadnjem redu, lease pušten |

Postojećih 30 testova glavnog speca i 7 settle speca prolaze nepromijenjeni.

## 5. Migracija

`20280108120000_w343_webhook_state_lease`, add-only:

```sql
ALTER TABLE "SecurityAuditWebhookState" ADD COLUMN IF NOT EXISTS "lockOwner" TEXT;
ALTER TABLE "SecurityAuditWebhookState" ADD COLUMN IF NOT EXISTS "lockUntil" TIMESTAMP(3);
```

Postojeći red stanja ostaje valjan i sljedeći tick ga prisvoji; nema backfill-a, nema brisanja, nema promjene semantike postojećih kolona.
