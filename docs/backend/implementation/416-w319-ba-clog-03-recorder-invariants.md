# W3.19 — `BA-clog-03`: recorder provjerava ono što tvrdi

**Datum:** 2026-12-03
**Nalaz:** [`BA-clog-03`](../audits/43-change-log.md#6-centralni-recorder-ne-provodi-invariante) (P1, `change-log`)
**Veze:** audit 43 §6, §16 red 03; [`W3.16`](413-w316-ba-clog-05-change-log-transaction.md) (transaction), [`W3.17`](414-w317-ba-clog-01-missing-null-op-model.md) (op model), [`W3.18`](415-w318-ba-clog-02-empty-containers.md) (kontejneri)

## 1. Nalaz

`recordChangeLog` je radio samo `changeLog.create`. Sve invariante koje modul deklarira čuvali su calleri — ili niko:

- `reason` je mogao biti prazan ili duži od 512 (validacija je postojala samo u `requireChangeReason`, koju su neki wrapperi zvali a neki ne);
- `entityType`/`entityId` u redu i `diff.resourceType`/`resourceId` u payload-u su dva zapisa iste činjenice — mogli su se razići;
- `action` dolazi iz JSON-a, pa je vrijednost van `create/update/delete` prolazila;
- `changes` je mogao biti zapis starog oblika (`{path, before, after}`) ili `add` bez vrijednosti;
- akcija je mogla tvrditi stanje koje payload ne sadrži (`create` sa praznim `after`, `delete` sa praznim `before`).

Posljedica: svaki čitalac (`listChangeLogs`, ticket history, tri frontend prikaza) morao je da se brani od podataka koje pisac nije smio proizvesti.

## 2. Šta se sada provjerava

`assertChangeLogInvariants` se poziva **prije** `changeLog.create`; ako padne, u bazu ne ode ništa.

| invarijanta | kod greške |
| --- | --- |
| `reason` nije blank, trimovan, ≤ 512 | `REASON_REQUIRED` |
| `entityType`/`entityId` nisu prazni (i trimuju se) | `SUBJECT_REQUIRED` |
| `action` ∈ `create/update/delete` | `ACTION_INVALID` |
| `diff.resourceType/resourceId` = `entityType/entityId` | `RESOURCE_MISMATCH` |
| `changes` je niz op-zapisa; svaki ima `op` i tačno svoju stranu | `DIFF_INVALID` |
| `before`/`after` su JSON-serijalizabilni | `DIFF_INVALID` |
| `create` ima `after`, `delete` ima `before`, `update` ima obje strane | `DIFF_CONTRADICTS_ACTION` |

### 2.1 Dvije pravilo-ideje iz audita su svjesno **odbačene**

Audit predlaže i „create ima prazan `before`", „delete prazan `after`" i „update stvarne `changes`". Prvo i treće bi u ovom kodu odbili legitimne upise, što je provjereno mjerenjem, ne pretpostavkom: instrumentiran je recorder i pušten cijeli suite (6.580 testova).

| kandidat | šta je izmjereno | odluka |
| --- | --- | --- |
| `create` ⇒ prazan `before` | 825 pojavljivanja: routing loguje **resolution** prije i poslije kreiranja pravila, a postavke **stanje** postavke (kreiran ključ bez vrijednosti i dalje ima `key` i `visibility`) | ne provjerava se; provjerava se da `after` postoji |
| `update` ⇒ `changes` neprazan | 97 pojavljivanja: idempotentan upis (ista vrijednost postavke, ponovljen guardrail) je stvarna operacija; odbijanje bi no-op upis pretvorilo u grešku | ne provjerava se; prazan `changes` je istinita tvrdnja „operacija nije promijenila stanje" |
| `delete` ⇒ prazan `after` | 0 nakon popravke (vidi §3) | provjerava se da `before` postoji |
| `entityType`/`entityId` = `resource*` | 0 razdvajanja | provjerava se |
| blank `reason` | 0 | provjerava se |

Odluka je dio ugovora i zaključana je testom (`change-log-invariants.spec.ts`, dva zadnja testa), da je neko ne „popravi" nazad u nešto što ruši routing ili idempotentne upise.

## 3. Tri stvarno kontradiktorna reda su popravljena

Mjerenje je pokazalo gdje pisac proizvodi red koji sam sebi protivurječi:

1. **Postavke, `create` sa `null` vrijednošću** — payload je nosio `before` stanje sa `value: null` i `after` isto takvo stanje, pa je „kreirano" imalo `changes: []`. Sada `create` ima `before: {}`, a `changes` su `add key/value/visibility`. Default vrijednost ionako dolazi iz registra, ne iz historije.
2. **Brisanje članka baze znanja** — `after: current` (ista snapshot kao `before`) davalo je `changes: []` na `delete`. Sada je `after: null` → `{}`, pa red opisuje uklanjanje.
3. **Povjerljivi pristup** — pregled/odbijanje se logovao kao `update` sa praznim `before`. To nije izmjena stanja nego **događaj**; sada je `create` (break-glass je i bio), pa red tvrdi ono što se dogodilo.

## 4. Typed command factory

`createChangeLogCommand({ entityType, entityId, action, reason, before, after, actorUserId, scope? })` gradi diff **iz** subjekta, normalizuje reason i odmah validira. Time razdvajanje `entityType`/`resourceType` prestaje biti moguće u kodu koji ga koristi. Migrirani su svi wrapperi koji su ručno gradili isti par: `recordTicketChange`, `recordCollaborationChange`, `recordSlaChange`, `recordTemplatesChange`, `recordKnowledgeArticleChange`, `recordConfidentialAccessAudit`, `recordConfigVersionChange`, `recordRoutedRuleChange` (create/update/delete), `ensureInstallSeedRouting`.

Postavke, CSAT i install-complete zadržavaju svoj diff builder jer rediguju vrijednosti i dodaju `resetDependents`; oni idu kroz isti `assertChangeLogInvariants` u recorderu.

## 5. DB-level minimalna provjera

Migracija `20271203100000_w319_change_log_row_invariants` dodaje `CHECK` constraint-e koji ponavljaju ono što SQL može izraziti:

```sql
ALTER TABLE "ChangeLog"
    ADD CONSTRAINT "ChangeLog_reason_not_blank" CHECK (btrim("reason") <> '') NOT VALID,
    ADD CONSTRAINT "ChangeLog_reason_length" CHECK (char_length("reason") <= 512) NOT VALID,
    ADD CONSTRAINT "ChangeLog_entity_type_not_blank" CHECK (btrim("entityType") <> '') NOT VALID,
    ADD CONSTRAINT "ChangeLog_entity_id_not_blank" CHECK (btrim("entityId") <> '') NOT VALID;
```

`NOT VALID` je namjeran: redovi upisani prije ovog paketa ostaju netaknuti (API je do sada primao bilo kakav reason), a svaki novi ili izmijenjeni red se provjerava — pa pisac koji zaobiđe recorder ne može u bazu ubaciti prazan subjekt ili blank reason. Akcija i resurs žive u JSON-u i ostaju provjera u TypeScriptu. Sentinel `expectedSchemaMigration` je pomjeren (contract + literalni test).

## 6. Dokaz

**`change-log-invariants.spec.ts` — 10:** prihvatanje konzistentnog reda uz normalizaciju reasona i subjekta; blank/predugačak reason; prazan subjekt; nepoznata akcija; razdvojen resurs (oba smjera); neispravni `changes` (legacy oblik, `add` bez vrijednosti, ne-niz, `undefined` snapshot); akcija bez strane o kojoj govori (`create`/`delete`/`update`); **i dva testa koja zaključavaju odbačena pravila** (create sa domain snapshotom, update bez promjena).

**`change-log-command.spec.ts` — 5:** diff izveden iz subjekta, normalizacija reasona, scope samo kad postoji, odbijanje nemoguće komande, create/delete smjer vidljiv u `changes`.

**`record-change-log.invariants.spec.ts` — 4:** recorder ne upisuje ništa kad red opisuje drugi resurs, kad je reason blank ili kad akcija protivurječi snapshotima; i upisuje normalizovan reason kad je red konzistentan.

**`change-log-invariants.integration.spec.ts` — 4 (stvarni PostgreSQL):** baza odbija blank reason i prazan `entityType` i kad se recorder zaobiđe; recorder odbija red bez ijednog upisa; konzistentan red se upisuje sa trimovanim reasonom i op-zapisima.

**Registracija integracionih specova:** `change-log-transaction.integration.spec.ts` iz W3.16 nije bio u `run-isolated-integration.mjs`, pa se u CI-ju *preskakao* (lokalno je prolazio jer je `PRIVACY_IT_DATABASE_URL` bio postavljen). Sada su u listi i on i novi spec — inače bi i ovaj paket imao dokaz koji se ne izvršava.

Lokalno: backend `jest src/modules` **1004 suite / 6193 testa**, `src/common` **50 suite / 290 testova**; `tsc --noEmit`, ESLint, `db:validate`, `db:generate`, `check:prisma-generated`, `wiring:check`, `db:migration-policy:check` (136 migracija) zeleni.

## 7. Migracija

Jedna aditivna migracija (CHECK constraint-i, `NOT VALID`), bez izmjene kolona i bez prepisivanja redova. Runtime sentinel je pomjeren na novu migraciju.

## 8. Granica

- **Actor** (postoji/dozvoljen/deleted/system) nije dio ovog paketa — `BA-clog-18`.
- **Veličina/dubina/broj čvorova diffa** i ciklusi — `BA-clog-16`; ovdje se provjerava samo JSON-serijalizabilnost.
- **Redakcija** sadržaja ostaje `BA-clog-04` (`W3.20`), a `before/after/changes` dupliranje `BA-clog-13`.
- **`requestId`/`transactionId`/idempotency** — `BA-clog-14`.
- **DB provjera ne pokriva akciju ni resurs** jer žive u JSON-u; to ostaje invarijanta recordera, a ne constraint.
- **Legacy redovi ostaju kakvi su**: constraint-i su `NOT VALID`, pa istorija nije ni prepravljena ni „počišćena" da bi provjera prošla.
