# W3.42 — `BA-security-audit-webhook-04`: settle koji ne pogađa, nego zna

**Datum:** 2027-01-08
**Nalaz:** [`BA-security-audit-webhook-04`](../audits/10-security-audit-webhook.md#ba-security-audit-webhook-04--settle-cursor-može-preskočiti-kasno-commitovane-redove) (settle cursor može preskočiti kasno commitovane redove, P2)
**Veze:** [`W3.22`](419-w322-ba-security-audit-webhook-01-quarantine-replay.md) (karantena — jedini legitimni preskok), [`W3.23`](420-w323-ba-security-audit-webhook-02-activation-watermark.md) (activation watermark — isti obrazac „upisi granicu, ne procjenu"), [`W3.21`](418-w321-ba-security-audit-webhook-03-egress-policy.md) (egress)
**Migracija:** **ne** — nema nove kolone; granica se čita iz `pg_stat_activity`.

## 1. Defekt

Kursor je bio `(createdAt, id)`, a red je postajao podoban kad je `createdAt <= now - 10s`. Deset sekundi je **heuristika o redu commitovanja**, ne činjenica.

Postgres `now()` — a `AuditLog.createdAt` je `@default(now())` — vraća **početak transakcije**, ne trenutak upisa. Transakcija koja traje duže od settle prozora:

1. počne u `T0`;
2. upiše audit red sa `createdAt = T0`;
3. commit-uje u `T0 + 30s`.

U međuvremenu je tick u `T0 + 12s` vidio redove novije od `T0 + 2s`, izvezao ih i pomjerio kursor na `T0 + 2s`. Kad transakcija konačno commit-uje, njen red ima `createdAt = T0 < kursor` — **nikad se ne izveze**, a nijedno stanje to ne kaže. Za sigurnosni kanal to je najgora vrsta greške: tihi gubitak događaja koji izgleda kao „nema događaja".

## 2. Zamjena: granica koja je činjenica

Umjesto „prošlo je 10 sekundi", tick pita bazu **koje su transakcije još otvorene**:

```sql
SELECT min(xact_start) AS oldest,
       count(*) FILTER (WHERE xact_start IS NULL AND state <> 'idle') AS unreadable
  FROM pg_stat_activity
 WHERE datname = current_database()
   AND pid <> pg_backend_pid()
```

Odatle slijedi dokaz:

- svaki red u `audit_log` nosi `createdAt = now()` = **početak** svoje transakcije;
- transakcija koja je otvorena u trenutku ove provjere može u budućnosti upisati samo redove sa `createdAt >= xact_start`;
- dakle red sa `createdAt` **ispod** `min(xact_start)` ne može biti pretečen kasnijim commit-om.

`resolveAuditWebhookSettledBefore` vraća `min(now - settle, oldest - 1ms)`:

| dio | zašto ostaje |
|---|---|
| `now - settle` | pod za odstupanje satova i za slučaj kad nijedna transakcija nije otvorena; nikad ne čini prozor **novijim** |
| `oldest - 1ms` | otvorena transakcija upisuje red tačno na svom `xact_start`; taj milisekund mora ostati **iza** kursora, inače bi kasni red mogao izgubiti tie-break po `id`-u |

Jedan milisekund manje košta jedan tick i uklanja jedini trenutak u kojem se kasni red može izjednačiti sa već izvezenim.

## 3. Šta ostaje pretpostavka — i zašto se vidi

`pg_stat_activity` prikazuje `xact_start` tuđih sesija samo ulozi sa `pg_read_all_stats`. Zato store ne vraća samo `oldest`, nego i broj sesija koje **ne može pročitati**; delivery tad loguje `security_audit_webhook_settle_unreadable=<n>` i ne tvrdi da je granica potpuna. Garancija vrijedi kad svi pisci `audit_log`-a koriste aplikacijsku rolu — što je način na koji backend radi.

Ovo nije „ostavljeno za kasnije": to je jedina pretpostavka koja je ostala, imenovana je u kodu, u logu i ovdje.

## 4. Dokaz

| test | šta dokazuje |
|---|---|
| `resolveAuditWebhookSettledBefore` ×3 | pod `now - settle` kad nema otvorenih transakcija; prozor pomjeren na `oldest - 1ms`; **ne** pomjera se na novije kad je otvorena transakcija mlađa od poda |
| `exports a row committed after newer ones, exactly once` | tick 1 ništa (transakcija otvorena, noviji red u settle prozoru), commit, tick 2 izvozi **oba** reda u redu `createdAt` — tačno jednom |
| `would have lost that row under the wall-clock-only window` | ista scena sa starim pravilom: noviji red se izveze, kasni red **nestane** — regresija zapisana kao test, ne kao tvrdnja |
| `warns when the role cannot read every open transaction` | `unreadable=2` daje warning umjesto tišine |
| `does not move the cursor past a transaction that is still open (W3.42)` (integracija, PostgreSQL) | drži **stvarnu** transakciju otvorenu ~13,5 s: stari pod već sadrži red koji je druga sesija commitovala, commit-safe granica ne sadrži nijedan; poslije commit-a oba reda izlaze u redu |

## 5. Rezultat

- `security-audit-webhook.spec.ts`: **30** testova ✓ (nepromijenjeni)
- `security-audit-webhook.settle.spec.ts`: **7** testova ✓ (novi)
- `security-audit-webhook.quarantine.integration.spec.ts`: 7 testova, lokalno skipped (nema PostgreSQL-a); u CI integracionom jobu prolazi uz pravu bazu
- `nest build` ✓, `eslint` ✓

Kursor se više ne pomjera na osnovu proteklog vremena, nego na osnovu toga da nijedna transakcija koja bi mogla upisati stariji red nije više otvorena.
