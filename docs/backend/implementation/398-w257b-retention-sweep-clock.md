# W2.57b — retention sweep je miješao dva sata i zbog toga tiho ne bi radio ništa

**Datum:** 2026-12-01
**Nalaz:** novi (nije u registru) — otkriven crvenim CI poslom na PR #88, ne kodom iz `W2.57`
**Veze:** [`W2.57`/397](397-w257-ba-authorization-08-canonical-path.md) (PR u kojem je otkriven), `privacy/retention` (paket `W2.x` iz Vala 7)

## 1. Šta se dogodilo

PR #88 je pao na poslu **Backend PostgreSQL + Redis integration**, u testu
`retention (integration) › nightly sweep runs once per night inside the window, in order`:

```
expect(runs.map((run) => run.category)).toEqual([...7 kategorija...])
Received: Array []
```

Izmjereno: posao je isti test **prošao** tri sata ranije (run `46519821893`, PR #86), na gotovo identičnom stablu.
Razlika nije bila kod nego **sat**:

| Vrijeme | `Date.now()` | Test traži noć | Ishod |
| --- | --- | --- | --- |
| 2026-11-30 ~22:00Z | prije `2026-12-01T02:15Z` | `2026-12-01T01:45Z` | prolazi |
| 2026-12-01 ~05:56Z | **poslije** `2026-12-01T02:15Z` | `2026-12-01T01:45Z` | pada, `[]` |

## 2. Uzrok

`RetentionService.sweepNightly(now)` prima **injektovani** trenutak (testovi, i pozivalac koji pita za određenu noć),
ali je budžet računao iz tog istog trenutka, a trošio ga po zidnom satu:

```ts
const deadline = new Date(now.getTime() + configuration.maxMinutesPerNight * 60_000); // injektovano
...
if (Date.now() >= deadline.getTime()) break;                                          // realno
```

Kad je `now` noć koja je već prošla, `Date.now()` je odmah iznad `deadline`-a → petlja pukne u prvoj iteraciji i
vrati `[]`. To nije „test je zastario": **servis je tiho odgovorio da je budžet potrošen** iako nije potrošio ni
sekundu. Isti oblik poziva (`sweepNightly(noćKojaJeProšla)`) u produkciji bi značio da noćni sweep ne uradi ništa,
a prijavi se kao uspješan poziv bez greške.

## 3. Korekcija

Budžet se mjeri stvarnim proteklim vremenom od ulaska u sweep:

```ts
const deadline = new Date(Date.now() + configuration.maxMinutesPerNight * 60_000);
```

Produkcijsko ponašanje je nepromijenjeno (`now` je `new Date()` ako nije zadat), a injektovani `now` sada radi
samo ono za šta je zamišljen: granicu noći (`nightlyRunKey`), odsjeke (`retentionCutoff`) i ključ deduplikacije.

## 4. Dokaz

Novi `retention.service.spec.ts` (2 testa, bez baze): redis fake odbija svaki lock kategorije — kao konkurentni
worker — pa sweep mora proći kroz svih sedam kategorija. Test mjeri **da li je petlja uopšte radila**:

| Implementacija | Rezultat |
| --- | --- |
| stara (`now + N min`) | **1 failed** — sweep vrati `[]` bez ijednog locka |
| nova (realno proteklo vrijeme) | **2 passed** |

Ostalo lokalno: `jest src/modules/privacy/retention` **7 suite / 36 testova** prolazi (16 skipped — integracija bez
baze), `npm run build` ✓, `eslint` ✓. Integracijski spec koji je pao nije izvršen lokalno (traži
`PRIVACY_IT_DATABASE_URL`); njegov dokaz je zeleni CI posao koji ga je i našao.

## 5. Granica

- Ovo **nije** regresija iz `W2.57`; klasifikator read-only režima nema veze sa retention sweepom. Nalaz je postojao
  od kad je sweep dobio injektovani `now`, a vidljiv je postao tek kad je zidni sat prešao datum koji test hardkodira.
- Test u integracijskom specu ostaje kakav jeste (hardkodirana noć `2026-12-01`): nakon popravke više ne zavisi od
  zidnog sata. Popravljati test da prikrije miješanje satova bilo bi pogrešno.
- Budžet i dalje mjeri **zidno vrijeme**, pa sweep koji traje duže od `maxMinutesPerNight` ostavlja kategorije za
  sljedeću noć — to je namjera, ne regresija.

## 6. Reference

- Kod: `backend/src/modules/privacy/retention/retention.service.ts` (`sweepNightly`)
- Test: `backend/src/modules/privacy/retention/retention.service.spec.ts`
- Crveni posao: run `46584771399`, job `142427929221`
- Zeleni run istog posla prije nalaza: run `46519821893` (PR #86)
