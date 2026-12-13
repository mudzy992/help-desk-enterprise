# W3.93 — `BA-config-versioning-20`: matrica dokaza (concurrency / fault / parity)

**Datum:** 2026-10-29
**Nalaz:** [`BA-config-versioning-20`](../audits/30-config-versioning.md) (Tri od četiri suitea compile-blockirana; nema concurrency/fault/parity test matrice, P3)
**Veze:** [`W3.84`](470-w384-ba-clog-20-change-log-test-matrix.md) (isti obrazac za change-log), [`W3.27`](424-w327-ba-config-versioning-04-single-active-activation.md) (aktivacija pod lockom), [`W3.32`](429-w332-ba-config-versioning-08-10-identity-and-status-inside-transaction.md) (numeracija i status u transakciji), [`W3.64`](431-w364-ba-config-versioning-12-shadow-evidence.md) (shadow dokaz), [`W3.67`](434-w367-ba-config-versioning-15-snapshot-integrity-and-pagination.md) (integritet), [`W3.92`](478-w392-ba-config-versioning-19-audit-for-creates-reads-and-refusals.md) (audit čitanja)
**Migracija:** **nema** — paket ne dira šemu, upite ni produkcijski kod; dodaje dokaz i jedan guard.

## 1. Defekt

Nalaz je imao dva dijela, a samo je prvi bio o compile-u:

```text
Tri od četiri suitea compile-blockirana; nema concurrency/fault/parity test matrice
```

Compile-blokade su nestale još u `W3.32`/`W3.33` — ali **drugi dio je ostao tačan i pogoršao se**: modul danas ima **59 spec fajlova** i 407 testova, a nigdje u repozitoriju nije pisalo koji fajl dokazuje koju tvrdnju. Iz toga slijede dvije stvarne posljedice, i obje su se već desile:

1. **Tabela u dokumentu koju niko ne provjerava tiho istrune.** Preimenovan `it(...)` ili obrisan spec ne obara nijedan test, jer nijedan test ne zna da je taj dokaz bio obećan.
2. **Dokaz postoji, ali ne tvrdi ono što audit misli.** Od **36** kodova u `configVersioningErrorCodes`, **19 nije bilo imenovano ni u jednom specu** — uključujući `CONFIG_APPLY_FAILED`, `CONFIG_SHADOW_THRESHOLD_NOT_MET`, `CONFIG_CATALOG_STATE_CONFLICT` i sva četiri paketna odbijanja. Kod je mogao biti preimenovan, spojen ili izbačen, a CI bi ostao zelen dok ekran gubi poruku.

Mjerljivo prije paketa:

```text
spec fajlova: 56        testova: ~370
kodova odbijanja: 36    bez ijednog imena u specu: 19
matrica: ne postoji
```

## 2. Rješenje

### 2.1 `config-versioning-test-matrix.ts` — tabela kao kod

| izvoz | šta je |
| --- | --- |
| `configVersioningAuditFlows` | **19** fraza: 10 iz audit 30 §11 („Ne pokriva: …\") + tri riječi nalaza (`concurrency`, `fault`, `parity`) + audit trag, odbijanja, matrica, API i retention |
| `configVersioningTestMatrix` | **19** redova: `id`, `family`, `claim` (jedna rečenica), `auditFlows`, `specs` (svaki spec koji tvrdnju nosi), `evidence` (bar jedan **tačan naslov testa**) |
| `checkConfigVersioningTestMatrix(sources)` | čista funkcija → `unknownSpecs`, `unknownTests`, `orphanSpecs`, `unmappedAuditFlows`, `emptyRows`, `duplicateIds`, `specs` |
| `parseConfigVersioningTestTitles(source)` | čita `it`/`test`, `it.each([...])('…')`, `skip`, i odmota `\uXXXX` i `\'` |
| `unprovenConfigVersioningErrorCodes(sources, codes)` | kodovi koje **nijedan** spec ne imenuje (ni simbolom ni literalom) |

Familije i redovi:

| familija | redova | primjer tvrdnje |
| --- | ---: | --- |
| `concurrency` | 4 | dvije paralelne aktivacije → tačno jedan ACTIVE; dva kreatora → dva broja; dva importa istog paketa → jedan prolaz |
| `fault` | 4 | pad u domenu ne ostavlja ACTIVE; korumpiran snimak se ne parsira; shadow odbija nemjerljiv uzorak; paket se odbija po imenu |
| `parity` | 3 | primijenjeno = snimak; rollback vraća raniji snimak; collect i apply čitaju iste domene |
| `lifecycle` | 2 | istekao snimak je skelet i odbija se po imenu; validacija kapija i kad je prekidač isključen |
| `api` | 2 | kursor je broj verzije; svaka mutirajuća ruta nosi svoju dozvolu |
| `audit` / `refusal` / `matrix` | 3 | čitanje sadržaja ostavlja red; svaki kod je imenovan; ova tabela se provjerava |

### 2.2 Guard: `config-versioning-test-matrix.spec.ts`

Spec **čita fajlove modula s diska** na svakom pokretanju (`readdirSync`), pa se ne može „složiti" s preimenovanjem koje nije vidio. Crven je na pet načina, i svaki ima sintetički test:

1. red imenuje **spec** kojeg nema (dokaz je obrisan);
2. red imenuje **naslov testa** kojeg u fajlu nema (dokaz je preimenovan);
3. postoji **spec koji nijedan red ne pominje** (58. fajl je siroče);
4. **fraza audita** bez reda (rečenica koju tabela zamjenjuje);
5. **kod odbijanja** koji nijedan spec ne imenuje.

Uz to: dupli `id`, red bez `claim`-a/speca/dokaza. Devet testova guarda; osam hrani checker **sintetičkim** redovima — guard koji se ne može zacrveniti ne dokazuje ništa.

### 2.3 Popunjena rupa: 19 kodova bez imena

`config-versioning-refusals.spec.ts` — **19 testova**, svaki tvrdi **kod**, ne „bacio je":

| sloj | kodovi |
| --- | --- |
| **raised** (unit dohvati funkciju koja odbija) | `CONFIG_VERSIONING_DISABLED`, `SHADOW_MODE_DISABLED`, `CONFIG_SHADOW_NOT_READY`, `CONFIG_VERSION_ALREADY_ACTIVE`, `NO_PREVIOUS_CONFIG_VERSION`, `INVALID_CONFIG_SNAPSHOT`, `CONFIG_SNAPSHOT_TOO_LARGE`, `CONFIG_PAGE_CURSOR_INVALID`, `CONFIG_VERSION_AGAINST_NOT_FOUND`, `CONFIG_APPLY_FAILED`, `CONFIG_CATALOG_STATE_CONFLICT`, `CONFIG_CATALOG_INVARIANT_VIOLATION`, `CONFIG_SHADOW_THRESHOLD_NOT_MET`, `CONFIG_PACKAGE_SIGNATURE_INVALID`, `CONFIG_PACKAGE_UNRESOLVED_REFERENCES` |
| **mapped** (samo API granica ga može proizvesti) | `REASON_REQUIRED` (400), `CONFIG_TEMPLATES_INVARIANT_VIOLATION` (400), `CONFIG_PACKAGE_SOURCE_INCONSISTENT` (400), `CONFIG_PACKAGE_SIGNING_NOT_CONFIGURED` (503) |

Sloj je u **naslovu testa** (`raised:` / `mapped:`), pa se iz izlaza vidi šta je dokazano do kraja, a šta na granici — i matrica to ponavlja u `refusal-naming` redu.

### 2.4 Popunjena rupa: „scoped/global auth" iz §11

`config-versioning-authorization.spec.ts` čita **istu metadata** koju čita i guard: klasna politika je `config.version.read`, pet read ruta je **nasljeđuje** (zato nova read ruta ne može biti šira), a osam mutirajućih (create/validate/activate/rollback/shadow/export + import/preview) je **mijenja** svojom dozvolom. Test tvrdi i obrnuto: nijedna write ruta nema `config.version.read`, nijedna read ruta nema `settings.write`.

## 3. Dokaz

| šta | broj |
| --- | ---: |
| spec fajlova u modulu | **59** (bilo 56) |
| redova matrice | **19** |
| fraza audita | **19** |
| kodova odbijanja imenovanih testom | **36 / 36** (bilo 17 / 36) |
| `config-versioning-test-matrix.spec.ts` | 9 testova |
| `config-versioning-refusals.spec.ts` | 19 testova |
| `config-versioning-authorization.spec.ts` | 15 testova |
| `jest src/modules/config-versioning` | **53 suite / 386 testova prošlo**, 6 integracionih preskočeno bez Postgresa |
| `check-audit-policy-mocks`, `check-route-test-coverage`, `wiring:check`, ESLint | zeleni |

## 3a. CI dokaz

| run | šta je mjereno | ishod |
| --- | --- | --- |
| PR [#187](https://github.com/mudzy992/help-desk-enterprise/pull/187) `49102286329` (`777b5955`) | Backend build + test | ✓ 6m21s |
| | Backend container + supply chain | ✓ 3m54s |
| | Frontend build + test | ✓ 3m23s |
| | Docs guard | ✓ 10s |
| | Backend PostgreSQL + Redis integration (integracioni specovi modula) | ✓ 18m2s |
| | k6 `49102286303` | ✓ 8m34s |
| | E2E critical flows | ✗ prvi prolaz 3m25s (`09-config-ops`, timeout na `#session-email` — nijedna asercija o konfiguraciji nije izvršena) → **rerun ✓ 1m42s**, 1 spec / 1 passed |

## 4. Šta ostaje otvoreno (i zašto nije u ovom paketu)

- **E2E 09** i dalje ne pokriva sve iz §11 (dupli E2E, realtime, UI tokove). Matrica dokazuje šta modul može dokazati unit/integration slojem; E2E pokrivenost je zaseban posao i nije P3 nalaz ovog modula.
- Četiri koda su dokazana na **mapping** sloju, ne na mjestu podizanja: `CONFIG_TEMPLATES_INVARIANT_VIOLATION` (nastaje tek poslije upisa u punoj transakciji), `CONFIG_PACKAGE_SOURCE_INCONSISTENT`, `CONFIG_PACKAGE_SIGNING_NOT_CONFIGURED` i `REASON_REQUIRED` (nastaje mapiranjem `ChangeLogError`). Zapisano u `refusal-naming` redu, pa sljedeći paket može ih podići bez traženja.
- Šest integracionih suiteva (aktivacija, numeracija, import, shadow, invalidation, catalog/templates apply) traži `PRIVACY_IT_DATABASE_URL`; u CI-ju ih pokreće `Backend PostgreSQL + Redis integration` posao, lokalno se preskaču.
