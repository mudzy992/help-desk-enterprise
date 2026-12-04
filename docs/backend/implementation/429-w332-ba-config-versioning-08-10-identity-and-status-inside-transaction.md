# W3.32 — `BA-config-versioning-08`/`-09`/`-10`: broj verzije, status i rollback red nastaju u transakciji

**Datum:** 2026-12-06
**Nalazi:** [`BA-config-versioning-08`](../audits/30-config-versioning.md#13-registar-nalaza) (`nextVersionNumber` read-max race, P2), [`-09`](../audits/30-config-versioning.md#13-registar-nalaza) (validate/status bez CAS-a, P2), [`-10`](../audits/30-config-versioning.md#13-registar-nalaza) (rollback red van apply transakcije, P2)
**Veze:** [`W3.27`](424-w327-ba-config-versioning-04-single-active-activation.md) (activation lock + CAS promocija), [`W3.30`](427-w330-ba-config-versioning-03-validation-always-gates-activation.md) (validate kapija)

## 1. Zajednički mehanizam

Sva tri nalaza su ista greška u tri oblika: **odluka se donosi izvan transakcije koja je izvršava.**

| nalaz | prije |
| --- | --- |
| `-08` | `SELECT max(version) + 1` pa insert — dva pisca pročitaju isti maksimum; `version` je `@unique`, pa gubitnik dobije sirovi `P2002` i endpoint vrati 500 |
| `-09` | `update({ where: { id } })` — upisuje ono što je pozivalac odlučio kad god je odlučio i vraća red koji *vjeruje* da je proizveo |
| `-10` | rollback prvo insertuje svoj red (`VALIDATED`), pa otvara transakciju — neuspjeli apply ostavlja orphan verziju koja izgleda kao izvršen rollback |

Nema migracije: `version` je već `@unique`, jedinstveni indeks za jedan ACTIVE je već tu (`20271206100000_…`). Ono što je falilo je **kod koji poštuje te garancije**.

## 2. Rješenje

### `-08` — broj se bira pod bravom, u istoj transakciji

Novi `create-config-version-row.ts` je jedino mjesto gdje verzija nastaje:

```
BEGIN
  pg_advisory_xact_lock(hashtext('config-versioning:version-number'))
  SELECT max(version)            -- pod bravom
  INSERT … version = max + 1     -- ista transakcija
COMMIT
```

`createConfigVersion(prisma, …)` otvara transakciju i **retry-uje** gubitak utrke (do 3 pokušaja) — za pisca koji ne uzima bravu (starije izdanje u toku rollouta, ručni insert). Treći sudar prestaje i kaže `CONFIG_STALE` sa `context.reason = 'version-number-conflict'`, jer to više nije utrka nego neko ko drži brojeve van ovog koda.

**Redoslijed bravi je fiksan i zapisan:** activation → version-number → settings. Rollback sada uzima obje (`-10`), pa je redoslijed ono što deadlock čini nemogućim po konstrukciji.

### `-09` — status je compare-and-set

`repository.updateStatus(id, status)` je zamijenjen sa `transitionStatus(id, ['DRAFT'], 'VALIDATED')` (`updateMany` sa `where { id, status }`, `count === 1`). Kada CAS izgubi, `validate` **ponovo čita** red i razlikuje dvije situacije:

- drugi pisac je uradio istu stvar → odgovor je idempotentan (`valid: true`), jer je to tačno ono što je pozivalac tražio;
- red je otišao negdje drugo → `409 CONFIG_STALE`, jer odgovor „VALIDATED" za red koji je sada `ACTIVE` je laž.

### `-10` — rollback red nastaje unutar aktivacione transakcije

`persistActivatedConfigVersion` prima **tačno jedno** od `candidateId` / `createCandidate(tx)`. Redoslijed unutar transakcije: activation lock → `createCandidate` (koji uzima version-number lock) → čitanje state machine → apply → parity → demote → CAS promocija → change log → audit. Neuspjeli apply sada ne ostavlja ništa: ni red, ni broj.

## 3. Dokaz

| nivo | fajl | šta pokriva |
| --- | --- | --- |
| unit | `create-config-version-row.spec.ts` (5) | brava prije `max`, insert unutar transakcije, `max+1` i početak na 1, retry na `P2002`, odustajanje poslije tri pokušaja sa `CONFIG_STALE`/razlogom, prepoznavanje **samo** kolizije na `version` |
| unit | `config-version-status-cas.spec.ts` (4) | CAS umjesto blind update-a; idempotencija kad je drugi pisac uradio isto; `409` kad je red otišao dalje; nema dodira sa statusom koji je već napustio `DRAFT` |
| unit | `persist-activated-config-version.spec.ts` (+2) | candidate se stvara **unutar** transakcije i **poslije** brava (`['lock','create']`); aktivacija bez ijednog izvora kandidata je greška |
| unit | `execute-config-rollback.spec.ts` (prepravljen) | red nastaje kroz `createCandidate` sa transakcijskim klijentom, `VALIDATED`, a `candidateId` se ne pogađa prije transakcije |
| integracija | `config-version-number.integration.spec.ts` (2) | dvije **stvarne** konekcije istovremeno → dva različita, **uzastopna** broja (brava serijalizuje, nema praznine); unique indeks i dalje odbija duplikat za pisca koji ne uzima bravu |

Širi run: `jest {config-versioning,settings,audit-log,change-log,cli}` → **108 suita / 575 testova**; `build`, `eslint`, `wiring:check` (99/640), prisma gate — čisto.

## 4. Šta ostaje otvoreno

- `-11` (tiho preskakanje missing reda u catalog/forms/templates), `-12` (shadow bez zapisanog dokaza), `-13`/`-14` (ključevi/rotacija i granularni budžeti paketa), `-15`–`-17` (paginacija/veličina, retention, cache koherencija), `-18`–`-20` (sample/politika testova).
- Rollback transakcija sada nosi i kreiranje reda; ako apply postane znatno skuplji, `timeout` te transakcije je sljedeća stvar koju treba izmjeriti (danas ga ne dira).
