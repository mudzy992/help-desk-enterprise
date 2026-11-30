# W2.56a — E2E mapa specova: census umjesto tvrdnje o pokrivenosti

**Datum:** 2026-12-01
**Nalaz:** interni (CI kapija) — nije u registru backend nalaza, mijenja `scripts/e2e-spec-selection.mjs` i `ci.yml` ugovor
**Veze:** [`W2.56`/395](395-w256-ba-authorization-07-single-policy-guard.md), [`CI-KVALITETNA-KAPIJA.md` §17](../../plans/CI-KVALITETNA-KAPIJA.md#17-w256a--mapa-specova-je-tvrdila-pokrivenost-koju-nije-imala)

## 1. Šta se tvrdilo, a šta je izmjereno

Komentar u `scripts/e2e-spec-selection.mjs` (od 2026-11-27) tvrdio je:

> a file that matches no rule … falls back to the full smoke set, so an unknown change can only cost time, never coverage

Prvo mjerenje (2026-12-01) pokazalo je suprotno:

| Mjera | Vrijednost |
| --- | --- |
| Spec fajlova u `e2e/tests` | **63** (61 različit broj) |
| Brojeva koje je mapa mogla odabrati | **13** — `01,02,03,04,15,22,36,37,38,39,45,54,63` |
| Backend modula sa rutama | **41** |
| Modula bez ijednog pravila | **30** → fallback `01,02,03,15,22,54,63` |

Fallback nije „širi skup", nego skup za **tickets/routing/groups/OU/dashboard/a11y**. Za dva modula ne dira ni
jednu njihovu rutu:

| Modul | Fallback dira modul? | Stvarni spec |
| --- | --- | --- |
| `security` | **ne** (0 od 7) | 37 (auth security), 47 (rate limits) |
| `sla` | **ne** (0 od 7) | 07, 50, 55 |
| `users` | samo 22 (a11y) | 38, 41 |
| `reports` | 15 i 22 | 12, 17, 18, 55 |

## 2. Domino: 17 zatvorenih paketa sa browserom koji ih nije vidio

| Modul | Paketi | Šta je gate vrtio |
| --- | --- | --- |
| `security` | W2.23, W2.24, W2.48–W2.53 (**8**) | fallback — nula dodira |
| `users` | W2.10, W2.10b, W2.22, W2.26, W2.44–W2.47 (**8**) | fallback — samo a11y prelazi preko ekrana |
| `reports` + `sla` | **W2.56** | fallback — `/sla` bez ijednog dodira |

Dokaz tih paketa **nije bio slabiji na unit/integracijskom nivou** (svaki ima spec, a `W2.56` je i mogao biti
dokazan samo unit testom — dupli poziv evaluatora nije vidljiv kroz UI). Ali **browser sloj je bio nula** za
`security` i `sla`, a dokumentacija je tvrdila da fallback pokriva nepoznato.

Ovo je greška procesa, ne koda: pravila nisu dopunjavana kako se serija selila iz RBAC/grupa/OU u `users`,
`security`, `reports`, `sla`.

## 3. Korekcija

### 3.1 Mapa (21 novo pravilo)

Svako pravilo je izmjereno, ne pretpostavljeno: spec je onaj čiji kod stvarno poziva rute modula
(`e2e/tests/*.spec.ts`, literal putanje), a nijedno pravilo ne prelazi `maxMappedSpecs` (4).

| Modul | Specovi |
| --- | --- |
| `users` | 38, 41 |
| `security` | 37, 47 |
| `reports` | 12, 17, 18, 55 |
| `sla` | 07, 42, 50 |
| `problems` | 29, 30 |
| `changes` | 31, 32 |
| `assets` | 23, 24, 28 |
| `privacy` | 20, 43 |
| `status-page` | 21 |
| `on-call` | 44 |
| `knowledge-base` | 34 |
| `search` | 60 |
| `templates` | 16 |
| `service-catalog` | 42, 01 |
| `service-onboarding` | 42 |
| `settings` | 42, 43 |
| `config-versioning` | 09 |
| `ops-health` | 35 |
| `teams` | 33 |
| `integration-queue` | 57 |
| `docs` | 49 |

Mapirani brojevi: **13 → 41**.

### 3.2 Izuzetci sa razlogom (8)

Modul bez browser speca **mora** biti imenovan; tišina je bila problem, ne odsustvo speca.

| Modul | Vrsta | Razlog |
| --- | --- | --- |
| `install` | `separate-job` | 51/52/53 voze instalacijski wizard u `e2e-install-wizard`; shared job ih odbija |
| `setup-checklist` | `separate-job` | samo wizard specovi (51/53) ga diraju |
| `health` | `infra` | `/health*` je liveness sonda — zovu ga Preflight i post-merge deploy gate |
| `observability` | `infra` | `/support-bundle` je operatorski download, ne tok u UI |
| `edge-extension` | `separate-surface` | browser ekstenzija; web spec je ne pokriva |
| `branding` | `covered-indirectly` | `/branding` čita shell; 16 i 54 tvrde renderovani rezultat |
| `inbound-email` | `inactive-spec` | spec 58 postoji ali se preskače bez `E2E_VAL6_INBOUND=1` |
| `policy-packs` | `no-spec-yet` | **prava rupa**: 5 ruta bez ijednog speca — sada vidljiva, u backlogu |

### 3.3 Census guard (5 novih testova)

`scripts/e2e-spec-selection.test.mjs` poredi mapu **i** izuzetke sa `docs/backend/backend-wiring-manifest.json`:

1. svaki modul sa rutama mora imati pravilo **ili** izuzetak (pita se stvarni selektor, pa `maxMappedSpecs` važi);
2. izuzetak koji više nije tačan (modul dobije pravilo) **ruši build**; svaki mora imati razlog > 20 znakova i
   poznatu vrstu; modul bez ruta ne smije biti u listi;
3. moduli iza 17 pogođenih paketa moraju biti mapirani (regresija se ne može vratiti);
4. `51/52/53` se ne smiju mapirati (wizard job ih posjeduje);
5. unija dva modula (users + security) daje `37,38,41,47`, bez fallbacka.

## 4. Dokazi

| Provjera | Rezultat |
| --- | --- |
| `node --test scripts/*.test.mjs` | **141/141** (19 u selektoru; 5 novih census testova) |
| `node scripts/check-workflows-yaml.mjs` | ✓ |
| `node scripts/check-docs-content.mjs` | ✓ 32 stranice / 8 prevoda / 10 provjera |
| `ci-change-scope.test.mjs` | fixture „nemapirano" prebačen sa `users/` na `scripts/` — test je i otkrio da je `users` sada mapiran |
| Backend | bez izmjene koda; `wiring:manifest` nepromijenjen (637 ruta) |

## 5. Granica

- Mapa popravlja **buduće** runove. Za 17 već zatvorenih paketa retro dokaz je zaseban dispatch nad trenutnim
  `master`-om (`specs=38,41,37,47,07,50,55,12,17`); on mjeri **današnji** deploy, ne tadašnji SHA.
- Pravilo kaže koji spec **može** vidjeti izmjenu; ne tvrdi da taj spec pokriva svaku granu te izmjene. Za
  `policy-packs` browser dokaza nema i to ostaje zapisano kao `no-spec-yet`.
- `maxMappedSpecs` (4) je nepromijenjen: modul koji bi tražio više specova i dalje pada na fallback — bolje
  vidljivo pravilo nego tiha zamjena skupa.

## 6. Reference

- Kod: `scripts/e2e-spec-selection.mjs`, `scripts/e2e-spec-selection.test.mjs`, `scripts/ci-change-scope.test.mjs`
- Census izvor: `docs/backend/backend-wiring-manifest.json`
- Odluka i kontekst: [`CI-KVALITETNA-KAPIJA.md` §17](../../plans/CI-KVALITETNA-KAPIJA.md), §2, §15
- Mapa u CI ugovoru: `e2e/README.md` (`## CI`)
