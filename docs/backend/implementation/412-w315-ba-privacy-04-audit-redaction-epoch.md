# W3.15 — `BA-privacy-04`: audit redaction je zapisan epoch, ne tiha prepisiva

**Datum:** 2026-12-03
**Nalaz:** [`BA-privacy-04`](../audits/11-privacy.md#ba-privacy-04--audit-redaction-nije-atomska-niti-chain-safe) (P1, `privacy`)
**Veze:** [`W3.14`](411-w314-ba-privacy-03-retention-lease.md) (`BA-privacy-03`), `BA-audit-log-01/04` (chain + anchor), [`W3.16`](EXECUTION-PLAN-REMAINING.md) (`BA-privacy-05`)

## 1. Nalaz

Erasure je brisala lične podatke iz `AuditLog.metadata`, markirala red sa `redactedAt` i onda **prepisivala hash cele chain-e** u istoj transakciji. Tri stvari nisu bile dokazive:

1. **Kompletnost.** Manifest je bio `metadata.entries` na `audit.redacted` redu, ograničen na **2000** id-jeva (`entriesTruncated`). Kod veće istorije niko ne može reći koji su redovi prepisani — a upravo to je dokaz da je redakcija bila potpuna.
2. **Autentičnost.** Prepisani hash-evi su validni; chain „verifikuje" i poslije legitimne redakcije **i** poslije toga da neko izmijeni istoriju i ponovo izvede sve hash-eve. Verifikator te dvije situacije nije razlikovao, a vanjski anchor je poslije redakcije samo prijavljivao `HEAD_MISMATCH` — isto što i pravi napad.
3. **Veza sa anchorom.** Anchor je potpisivao head, ali nije imao pojma *zašto* se head promijenio; sljedeće objavljivanje bi jednostavno blagoslovilo chain kakav god da je zatečen.

Acceptance nalaza: *crash/race/verify test dokazuje authorization, kompletnost i chain authenticity.*

## 2. Rješenje

### 2.1 Epoch: zapis o prepisivanju (`AuditChainEpoch`)

Nove tabele (aditivna migracija `20271203090000_w315_audit_chain_epoch`):

- `AuditChainEpoch` — `sequence` (monoton), `kind`, `erasureId`, `actorUserId` (autorizacija), `redactedCount`, `sealedCount`, `preHeads`/`postHeads` (`{partition: hash}` prije i poslije), `preHeadsDigest`/`postHeadsDigest` (kanonski SHA-256 tog mapа), `firstRowId`/`lastRowId`, `anchoredAt`.
- `AuditChainEpochEntry` — **po jedan red za svaki prepisani red**: `rowId`, `ordinal`, `previousHash`, `previousRowHash` (hash prije prepisivanja), `hashVersion`, `previousRedactedAt`.

Manifest je tabela, ne polje u metapodacima: **bez cap-a**, sa `ordinal`-om po kome se rupe vide, i sa hash-em koji je red nosio prije redakcije. `audit.redacted` (schema v2) sada nosi `epochId`, `epochSequence`, `preHeadsDigest`, `postHeadsDigest` — pokazivač na dokaz, ne kopiju skraćenog spiska.

### 2.2 Prepisivanje počinje tamo gdje promjena počinje

`redactedAt` ulazi u v4+ hash, pa redakcija pomjera hash reda **i svih kasnijih redova njegove particije** — to je neizbježno i zato epoch postoji. Ali stara petlja je učitala **cijelu** tabelu (`findMany()` bez `select`) i prepisivala sve od geneze. Sada:

- anchor je prvi redakcijom izmijenjen red u chain orderu; prije njega se ništa ne čita ni ne piše;
- dalje se ide keyset stranicama od 500, sa `select`-om samo potrebnih kolona — chain se nikad ne drži u memoriji;
- particija koja više ne mijenja `previousHash` ni `hash` je „konvergirala"; kad sve dirane particije konvergiraju, petlja staje.

### 2.3 Sve u jednoj transakciji, pod istim lockom

Redakcija drži `pg_advisory_xact_lock(auditLogMaintenanceLockKey)` (ekskluzivno) — `appendAuditLog` uzima isti ključ **shared**, pa append čeka. Redoslijed u transakciji: skeniraj → očisti metadata → prepiši hash-eve → upiši epoch + entries → appenduj `audit.redacted`. Pad bilo gdje = rollback svega: nema prepisanih hash-eva bez zapisa, ni zapisa bez prepisivanja.

### 2.4 Anchor imenuje epoch

`AuditChainAnchor` v2 nosi `chainEpoch: { sequence, postHeadsDigest }`; v1 anchor (bez tog polja) i dalje verifikuje, potpis se računa nad istim kanonskim payloadom proširenim samo kad polje postoji. `AuditAnchorRuntimeService.publish()` uzima najnoviji epoch, potpisuje head **zajedno** sa njim i, tek kad WORM sink prihvati anchor, markira `epoch.anchoredAt`. Anchor koji blagoslovi head poslije redakcije zato uvijek kaže i *koje* prepisivanje je taj head proizvelo.

### 2.5 Verifikacija

`GET /audit-log/verify` (postojeći `AuditLogService.verify()`) poslije verifikacije chain-e radi `verifyAuditRedactionEpochs`:

| Provjera | Razlog |
| --- | --- |
| svaki red sa `redactedAt` ima epoch entry | `UNCOVERED_REDACTION` — chain je prepisan bez zapisa |
| svaki epoch entry red još ima `redactedAt` | `ENTRY_WITHOUT_REDACTION` — redakcija je tiho poništena |
| entry red postoji, ili je ispod retention checkpointa | `ENTRY_ROW_MISSING` — nestao je red koji niko nije pokupio |
| `ordinal` 0..n-1 bez rupa, `entries.length === redactedCount` | `EPOCH_ORDER_BROKEN`, `EPOCH_COUNT_MISMATCH` |
| `auditChainHeadsDigest(preHeads/postHeads) === zapisani digest` | `EPOCH_DIGEST_MISMATCH` — map je izmijenjen u bazi |
| epoch stariji od grace (15 min) mora biti anchorovan | `EPOCH_UNANCHORED` |

Kad je anchor isključen u konfiguraciji, zadnja provjera se preskače (`unanchoredEpochs: null`) — nema šta da se čeka.

## 3. Dokaz

**`audit-chain-epoch.spec.ts` — 12 (bez baze):** kanonski digest glava; `insertAuditChainEpoch` potpisuje oba mapа i piše manifest u chunk-ovima od 500 (1200 entry-ja = 3 poziva); svih sedam verifikacionih ishoda (ok, uncovered, un-redacted, purged ispod/ned iznad checkpointa, digest mismatch, rupa u ordinalima / pogrešan count, unanchored sa i bez uključenog anchora); DB reader vraća `UNCOVERED_REDACTION` za prvi red bez epohe.

**`audit-redaction.epoch.spec.ts` — 6 (stvarni hash-evi, bez baze):**

1. redakcija ostavlja chain koji **verifikuje** `verifyAuditLogChain`-om, a prvih šest redova (prije prve izmijenjene) ostaje netaknuto — prepisivanje počinje na prvom redakcijom izmijenjenom redu;
2. epoch nosi **svaki** red sa hash-em koji je imao prije; `postHeads` je hash zadnjeg reda; `audit.redacted` ima `epochId` i nema `entriesTruncated`;
3. **2100** redakcijom izmijenjenih redova → 2100 entry-ja (stari cap je bio 2000), a marker više ne nosi skraćeni spisak;
4. pad append-a `audit.redacted` reda → rollback: nema epohe, nema promijenjenog hash-a ni `redactedAt`;
5. lock: ekskluzivni `pg_advisory_xact_lock` na strani redakcije, shared na strani append-a;
6. ništa za redaktovati → nema epohe, nema upisa.

**`anonymization.integration.spec.ts` (stvarni PostgreSQL, +3 provjere):** poslije prave erasure epoch ima `erasureId`, `entries.length === redactedCount`, ordinale 0..n-1, **svi** redovi sa `redactedAt` su pokriveni, `pre/postHeadsDigest` odgovaraju mapama, marker nosi isti digest, i `verifyAuditRedactionEpochs(...)` vraća `ok`; rollback test dokazuje da pad usred batcha ne ostavlja ni epoch; novi race test drži redakciju pauziranu na prvom `update` (dakle poslije ekskluzivnog locka) i dokazuje da **append čeka**, a chain poslije oba prolazi verifikaciju.

**`audit-anchor-runtime.service.spec.ts` (+1):** anchor v2 nosi `chainEpoch`, a `markChainEpochAnchored` se zove samo poslije prihvaćenog anchora.

Lokalno: `jest src/modules/audit-log src/modules/privacy` — **53 suite / 278 testova** (5 integracionih `skipped` bez `PRIVACY_IT_DATABASE_URL`); `tsc --noEmit` i ESLint zeleni; `db:migration-policy:check` **135**, `db:validate`, `wiring:check` **638 ruta**, `check:prisma-generated` 4/4.

## 4. Migracija

Dvije nove tabele, nula izmjena nad `AuditLog`:

```sql
CREATE TABLE "AuditChainEpoch" (… "sequence" SERIAL NOT NULL, "preHeads" JSONB …);
CREATE TABLE "AuditChainEpochEntry" (… CONSTRAINT "AuditChainEpochEntry_epochId_fkey" …);
```

Aditivno: postojeći redovi nastavljaju da verifikuju kao i prije, a njihova `redactedAt` polja (iz ranijih paketa) nemaju epoch — zato se prvi `verify` poslije nadogradnje može zaustaviti na `UNCOVERED_REDACTION` dok se ne pusti ponovni `privacy:replay` (koji je idempotentan) ili dok se istorijski redovi ne provuku kroz `verifyAuditRedactionEpochs` sa `purgedThroughId`. Ovo je namjerno: legacy redakcija **nije** bila zapisana, pa je i ne treba predstavljati kao zapisanu.

## 5. Granica

- **Epoch ne sprečava privilegovanog napadača** koji može da piše i u `AuditLog` i u `AuditChainEpoch*`. Ono što ostaje van njegovog domašaja je WORM anchor: svaki objavljeni anchor je nepromjenjiv i imenuje epoch (v2), pa se nedostatak epohe ili drugačiji digest vidi kao raskorak sa onim što je već potpisano.
- **v1 redovi ostaju „sealed"**: njihov hash se ne može preračunati (hash je nad metadata tekstom koji je obrisan), pa se pri prepisivanju mijenja samo link, ne i sadržaj — kao i prije ovog paketa.
- **`metadataDigest` se ne preračunava** poslije redakcije: ostaje commitment na ono što je red govorio prije brisanja. Zato verifikator za redaktovan red ne poredi metadata sa digestom — ali i zato redakcija ne može „dokazati" sadržaj koji je ostao.
- **Anchor se objavljuje po intervalu** (`AUDIT_ANCHOR_INTERVAL_MS`), ne u transakciji redakcije: epoch dobija `anchoredAt` na prvom sljedećem publish-u, a `EPOCH_UNANCHORED` je alarm sa 15 minuta grace-a, ne blokada erasure.
- **Audit retention (`privacy.retention.category=audit`) i dalje briše redove** i piše `AuditChainCheckpoint`; epoch entry za obrisani red se toleriše samo ispod checkpointa, i to se broji kao `purgedRows`.
