# W3.91 — `BA-config-versioning-18`: stratifikovan shadow uzorak sa mjerenom pokrivenošću

**Datum:** 2026-10-29
**Nalaz:** [`BA-config-versioning-18`](../audits/30-config-versioning.md) (Shadow sample zadnjih 200 tiketa nije stratifikovan ni coverage-mjeren, P3)
**Veze:** [`W3.64`](431-w364-ba-config-versioning-12-shadow-evidence.md) (dokaz i prag), [`W3.27`](424-w327-ba-config-versioning-04-single-active-activation.md) (aktivacija pod lockom), [`W3.69`](436-w369-ba-config-versioning-17-post-commit-invalidation.md) (post-commit koherencija)
**Migracija:** **nema** — dokaz živi u `ConfigVersion.shadowResult` (JSON), koji postoji od `W3.64`.

## 1. Defekt

Shadow provjera je čitala `ORDER BY createdAt DESC take 200` — uzorak **vremena**, ne **konfiguracije**:

- routing se rješava kroz lanac OU predaka i servis iz tiketa, SLA po prioritetu i servisu — a uzorak je sadržavao tačno one kombinacije koje su se zadesile u najnovijih 200 redova;
- pravilo za servis koji niko nije otvorio u tom prozoru nije bilo „nepromijenjeno", bilo je **neprovjereno**;
- rezultat je i dalje glasio `0 mismatches, accepted`, a **pokrivenost nije bila nigdje zapisana** — pa se „provjerili smo sve" moglo tvrditi bez ijednog broja koji to potvrđuje.

Dokaz koji prećuti šta nije gledao nije dokaz; to je isti razred greške kao `W3.87` (tvrdnja bez attestacije).

## 2. Rješenje

### 2.1 Prozor i stratifikacija

| | prije | sada |
| --- | --- | --- |
| šta se čita | 200 najnovijih tiketa | **prozor** od 400 najnovijih (`configVersioningShadowWindowSize`) |
| šta se sudi | ti isti 200 | **stratifikovan izbor** od 200 iz prozora |
| strat | — | `originUnitId \| serviceId \| priority` — tačno ulazi koje čitaju oba resolvera |

Izbor je **round-robin**: jedan tiket po stratumu po prolazu, pa tek onda drugi iz velikog stratuma. Rijetka kombinacija tako dobija mjesto umjesto da je pregazi najprometnija — i to je cijela poenta: uzorak od 200 tiketa iz jednog servisa ne smije izgledati kao uzorak cijele instalacije. Redoslijed je determinističan (`createdAt`, pa `id` kao tie-break: `createdAt` sam nije totalan poredak), pa je zapisan run reproducibilan iz istih redova.

### 2.2 Pokrivenost je dio dokaza

`ConfigShadowCoverage` ide uz rezultat:

```jsonc
{
  "windowSize": 251,
  "strata": 2, "coveredStrata": 2, "ratio": 1,
  "dimensions": {
    "originUnit": { "strata": 2, "covered": 2, "ratio": 1 },
    "service":    { "strata": 1, "covered": 1, "ratio": 1 },
    "priority":   { "strata": 2, "covered": 2, "ratio": 1 }
  }
}
```

Stroga mjera je **cijeli stratum** (sve tri vrijednosti), a po-dimenzionalne govore **šta je promašeno** — „services: 3/12" se čita drugačije od „priorities: 4/4". Samo brojevi, nikad sadržaj tiketa: politika ovog modula je da nijedno polje tiketa ne izlazi iz runa.

### 2.3 Prag koji se može uključiti

Novo podešavanje `private.configVersioning.shadowMode.minCoverageRatio` (0–1, **default 0**):

- `0` — pokrivenost se **bilježi** u dokazu i auditu, ali ne blokira (isto rezonovanje kao `shadowRequireAcceptedRun`: `shadowMode.enabled` je default uključen, pa bi svaka instalacija stala);
- `> 0` — run ispod praga dobija `reason: 'coverage'` i `accepted: false`, a **aktivaciona kapija** odbija promociju sa `409 CONFIG_SHADOW_THRESHOLD_NOT_MET` (`context.reason='coverage'`, sa `coverageRatio` i `minCoverageRatio`).

Prag se primjenjuje **u runu** (kao i `maxMismatchRatio`), pa dokaz uvijek nosi politiku po kojoj je suđen (`minCoverageRatio`, `policyVersion: 2`). Kapija dodatno provjerava prag pri aktivaciji, jer run iz starije verzije **nema** pokrivenost: uz uključen prag, „nepoznata pokrivenost" nije „dovoljna pokrivenost".

### 2.4 Redoslijed razloga

`no-sample` → `coverage` → `mismatch-ratio` → `accepted`. Jača tvrdnja pobjeđuje: „ništa nismo uzorkovali" je jače od „uzorkovali smo preusko", a oboje od „uzorkovali smo dovoljno i pomjerilo se".

### 2.5 Šta paket ne dira

- **Nema migracije**: `shadowResult` je JSON od `W3.64`; nova polja su aditivna, a stari redovi se čitaju defanzivno (`policyVersion: 1`, pokrivenost `0` — jer tako stari run i stoji: ne dokazuje ništa o pokrivenosti).
- **Audit**: `config_version.shadow` prelazi na schema **v2** (`coverageRatio`, `coveredStrata`, `strata`); kompatibilnost i schema registar su ažurirani u istom paketu, pa stari čitaoci i dalje vide svako polje koje su poznavali.
- Uzorak i dalje bounded (400 čitanja, 200 sudi) — trošak runa se mijenja samo po širini čitanja, ne po redu veličine.
- Frontend panel ostaje kakav jeste (dva mismatch broja); pokrivenost je u **odgovoru** API-ja (`version.shadow.coverage`), spremna za prikaz u sljedećem paketu.

## 3. Dokazi

| provjera | rezultat |
| --- | --- |
| `shadow-sample.spec.ts` (nov) | **10 testova** |
| `shadow-acceptance-policy.spec.ts` | 9 (4 nova: coverage prag, inkluzivna granica, `0` = samo izvještaj, `no-sample` prvi) |
| `assert-shadow-evidence-accepted.spec.ts` | +3 (bez pokrivenosti uz prag → 409, preuska pokrivenost → 409, prag `0` ne pita) |
| `execute-config-shadow.spec.ts` | +2 (prozor 400 + stratifikovan izbor; pokrivenost 0,8 ispod praga 0,9 → `coverage`) |
| `npx jest src/modules/config-versioning src/modules/audit-log src/modules/settings` | **727 prošlo / 0 palo** (39 skipped) |
| frontend `settings-registry-coverage` + `config-versions` + `format:check` | 13/13 + komponente zeleno, prettier čist |
| `tsc` / `lint` | 0 novih grešaka / 0 error |
| findings / Val 3 | **698 — 464 zatvoreno / 234 otvoreno**; Val 3 **84/86** |

Ključni testovi:

1. **Rijetki stratum preživljava**: 300 tiketa jedne kombinacije + 1 tiket druge → uzorak od 200 sadrži onaj jedan.
2. **Round-robin**: 3 tiketa u A + 1 u B, uzorak 3 → A, B, A (noviji prvo unutar stratuma).
3. **Determinizam**: isti prozor → isti uzorak.
4. **Stratum je trojka**: razlika u bilo kojem od OU/servis/prioritet daje drugi stratum.
5. Prozor manji od uzorka → uzorak je prozor; prazan prozor → prazan uzorak; veličina 0 → prazno.
6. **Pokrivenost**: 4 stratuma, uzorak 2 → `ratio 0,5`, po dimenzijama 2/2 OU, 1/2 servisa, 2/2 prioriteta.
7. Prazan prozor → `ratio 0` (ne 1); uzorak = prozor → `ratio 1`; zaokruživanje na 4 decimale.
8. **Run**: `take: 400`, `orderBy [{createdAt desc},{id desc}]`, uzorak 200, pokrivenost oba stratuma u dokazu.
9. **Prag**: 250 različitih stratuma, uzorak 200 → `ratio 0,8` < `0,9` → `accepted: false`, `reason: 'coverage'`, a **dokaz se ipak zapisuje** (kapija, ne run, odbija promociju).
10. **Kapija**: run bez `coverage` uz prag `0,5` → 409 `coverage` sa `coverageRatio: null`; prag `0` ne pita.
11. **Audit**: metadata sadrži `coverageRatio`/`coveredStrata`/`strata`, schema v2 registrovana u oba registra.

## 4. Acceptance

| zahtjev audita | gdje je ispunjen |
| --- | --- |
| stratifikovan sample (po OU/service/priority) | §2.1 `shadow-sample.ts`, testovi 1–4 |
| coverage metrika | §2.2 `ConfigShadowCoverage` u dokazu + auditu, testovi 6–7, 9, 11 |
| policy threshold | §2.3 `minCoverageRatio` (default 0), `reason: 'coverage'`, kapija 409 |
