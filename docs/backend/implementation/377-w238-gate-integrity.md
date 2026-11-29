# W2.38 — integritet kapija: audit politika u testovima, pokrivenost ruta, mirror invariant

- **Datum:** 2026-12-01
- **Grana:** `arena/864951a6-help-desk-enterprise`
- **Vrsta paketa:** hardening (nije novi BA nalaz; nastavak `W2.36c` / `W2.37b` / `W2.37c`)
- **Pogođeni moduli:** `test-support` (novi), `audit-log`, `groups`, `organizational-units`,
  `directory-sync` + `scripts/` i `e2e/`
- **Migracije:** nema
- **Promjena javnog API ugovora:** nema (nijedan kontroler, DTO ni error kod nije promijenjen)
- **Dodani guardovi u CI:** `check-audit-policy-mocks` (+ test), `check-route-test-coverage` (+ test),
  `e2e-spec-selection` test (postojeći test + 2 nova slučaja, sada u CI-ju)

## 1. Zašto ovaj paket postoji

`W2.37c` je popravio dva defekta koja je korisnik prijavio — brisanje grupe (`500
AUDIT_METADATA_FIELD_NOT_ALLOWED:group.deleted:dependencies`) i izmjenu OU („Ova OU nije u manual-only
katalogu“). Oba su prošla kroz **zeleni CI** i kroz **kompletan E2E**, iako su bila trivijalno reproduktivna u
produkciji. Uzrok nije bio nedostatak testova, nego to što su testovi mjerili **pogrešnu stvar**:

| Rupa | Kako je izgledala | Šta je mjerila |
| --- | --- | --- |
| Audit mock | `jest.mock('./record-group-change', () => ({ recordGroupChange: jest.fn() }))` u svakom write-path speku | „pozvao sam pisca“, nikad „ono što sam poslao je zakonito“ — pa `prepareAuditEntry` nije izvršen **nijednom** u testovima grupa |
| E2E cleanup | `request(...).catch(() => undefined)` i provjere **403** | „ruta postoji i odbija neovlaštenog“, nikad „ruta radi za ovlaštenog“ — a 403 nastaje prije transakcije |
| Selekcija E2E | mapiranje iz izmijenjenih fajlova u specove nije imalo pravilo za `groups/`, `organizational-units/`, `directory-sync/` | pad na fallback smoke set (`01,02,03,15,22,54`), koji ne dira ni brisanje grupe ni izmjenu OU |
| Mirror | create/update/delete su svaki provjeravali **svoju** kolonu u **svom** speku | nijedna zajednička tvrdnja da katalog i stablo nisu razišli |

Ovaj paket dodaje četiri kapije koje te četiri rupe drže zatvorenim. Nijedna od njih ne mijenja runtime.

## 2. Kapija 1 — audit politika se izvršava u svakom speku

Novi `backend/src/test-support/audit-writer-double.ts`:

```ts
jest.mock('./record-group-change', () => {
  const { createAuditWriterDouble } = jest.requireActual('../../test-support/audit-writer-double');
  return {
    recordGroupChange: jest.fn(
      createAuditWriterDouble(
        'recordGroupChange',
        jest.requireActual('./record-group-change').recordGroupChange,
      ).run,
    ),
  };
});
```

`createAuditWriterDouble(name, actualWrite)` ne vraća „uspjeh“ — poziva **stvarni** modul pisca nad lažnim
transakcionim klijentom (`auditLog.findFirst → null`, `auditLog.create` pamti redove, `$executeRaw`, permissivan
model-proxy za pisce koji prvo upišu poslovni red kao `recordServiceCatalogChange`). Zato se u svakom speku
izvršavaju registar akcija, allowlista metadata, scope pravilo i hash lanca. Test i dalje može tvrditi
`expect(recordGroupChange).toHaveBeenCalledWith(...)` jer je mock i dalje `jest.fn`, a zapisani redovi su
dostupni kroz `recordedAuditRows(name)`.

Konverzija: **71 spec fajl** (66 kroz balance-aware codemod + 5 ručno: četiri `delete-user`/`link`/`reset`/
`super-admin` speka sa `{ virtual: true }` i `change-schedule-downtime-sync` sa dvostrukim navodnicima i
dodatnim eksportom). Četiri mjesta koja su mock **nadjačavala** (`mockReset().mockResolvedValue(...)`,
`mockImplementation`) prepravljena su na `mockClear()` odnosno na delegiranje
`getAuditWriterDouble(name).run(...)`, da simulirani kvar ostane moguć a validacija ne bude ukinuta.

**Dokaz da kapija hvati defekt:** vraćanje allowliste na `schema(['before'])` sada obara **četiri** postojeća
speka grupa sa **istom** greškom koju je korisnik vidio (`AUDIT_METADATA_FIELD_NOT_ALLOWED:group.deleted:dependencies`),
iako ti spekovi ne tvrde ništa o auditu. Popravka ih vraća u zeleno.

Guard `scripts/check-audit-policy-mocks.mjs` (+ `node --test` test, **8** slučajeva) zabranjuje:

- `jest.mock('…/record-*-change' | '…/append-audit-log' | '…/record-audit-entry', …)` bez
  `createAuditWriterDouble(...)` — uključujući dvostruke navodnike i višelinijske fabrike;
- `mockReset` / `mockResolvedValue` / `mockImplementation` na imenovanom piscu bez `getAuditWriterDouble(...)`
  u istom pozivu (`mockClear()` je dozvoljen).

## 3. Kapija 2 — svaka mutirajuća ruta ima test koji tvrdi **uspjeh**

`scripts/check-route-test-coverage.mjs` čita `docs/backend/backend-wiring-manifest.json` (**635 ruta, 350
mutirajućih**: `POST`/`PUT`/`PATCH`/`DELETE`) i traži pojavu rute u `e2e/tests/*.spec.ts` ili
`backend/src/**/*.integration.spec.ts` koja tvrdi uspjeh (`requestJson` — baca na non-2xx, `toBe(200|201|204)`).
Poziv u `.catch(...)` (cleanup) i namjerno negativan test (`rejects`, `toBe(4xx)`) **ne** računaju.

- **Izmjereno:** 350 mutirajućih ruta, **137 pokriveno**, **213 u baseline-u**
  (`scripts/route-test-coverage.baseline.json`). Baseline smije samo da se **smanjuje**: guard pada na novu
  rupu, na porast broja rupa i na svaku `criticalRoutes` stavku koja je u baseline-u.
- `criticalRoutes` su rute na kojima je „nema testa“ već proizvelo produkcijski defekt:
  `POST /groups`, `DELETE /groups/:groupId`, `POST /organizational-units`,
  `PATCH /organizational-units/:organizationalUnitId`, `DELETE /organizational-units/:organizationalUnitId`,
  `POST /directory-sync/manual-catalog/organizational-units/from-tree`.
- Guard u svakom prolazu ispiše i **rupe po modulu** (`/tickets 25, /services 22, /install 18, …`), da se dug
  vidi, a ne samo broji.

Novi E2E `e2e/tests/63-groups-ou-lifecycle.spec.ts` pokriva upravo te kritične rute **uspjehom**:

1. `POST /organizational-units` — OU nastaje u stablu sa eksplicitnim DN-om (postojeći admin ugovor);
2. `PATCH /organizational-units/:id` sa **samo** `{ name }` — server izvodi `distinguishedName` i `ouPath` iz
   parenta (put na kojem je „nije u katalogu“ blokiralo izmjenu);
3. `POST …/from-tree` — dijete dobija DN iz stabla, a katalog-mirror red nastaje u istoj transakciji i vidi se
   na `GET …/manual-catalog/organizational-units`;
4. `POST /groups` pa `DELETE /groups/:id` — **204**, pa grupa nije u `GET /groups` (put koji je vraćao 500).
   Status detalja poslije brisanja je **403**, ne 404 — guard provjeri scope prije handlera;
5. `DELETE /organizational-units/:id` — `{ warnings }`, a „obrisano“ se tvrdi **stablom**
   (`unitIsInTree` = `false`), ne statusom detalja: poslije brisanja `GET /organizational-units/:id`
   vraća **403** (`OuAccessGuard`/scope odbiju prije handlera), pa je prvi prolaz speca pao na `403 ≠ 404`.
   Isto važi i za pod-Jedinicu kreiranu kroz `from-tree`; katalog red nestaje u istoj transakciji.

**Selekcija.** `scripts/e2e-spec-selection.mjs` je dobio pravila `groups → ['38','63']`,
`organizational-units → ['38','63']`, `directory-sync → ['63']`, `audit-log → ['01','38','63']` i frontend
`organizational-units → ['38','63']` (postavljena **poslije** užih pravila, tako da postojeća pobjeda ostaje), a
`scripts/e2e-spec-selection.test.mjs` zaključava ta pravila. Dvije dodatne rupe su zatvorene istim paketom, jer
su se pokazale **na ovom PR-u**:

- **Fallback je preskakao `63`.** Kad god diff dodirne više od `maxMappedSpecs` spekova (širok refaktor — ili
  samo izmjena `.github/workflows/ci.yml`), gate pada na smoke set `01,02,03,15,22,54`, koji ne dira ni brisanje
  grupe ni izmjenu OU. Zato uveden `alwaysRunSpecs = ['63']`: fallback je sada
  `01,02,03,15,22,54,63` — jedan spek više, a popravka se provjerava i u najširem diffu.
- **Nekodovne izmjene su forsirale fallback.** `.github/`, `backend/content/` (ogledalo dokumenata) i `.md` više ne
  ulaze u mapiranje, pa izmjena workflow-a ili dokumentacije pored izmjene `groups/delete-group.ts` daje `38,63`,
  a ne smoke set.

`scripts/e2e-spec-selection.test.mjs` je zato **14/14** (prije 12).

## 4. Kapija 3 — mirror invariant za create / update / delete

Novi `backend/src/test-support/catalog-mirror-invariant.ts` sa `findCatalogMirrorDrift(...)` (vraća listu
razloga) i `assertCatalogMirrorMatchesTree(...)` (baca `CATALOG_MIRROR_DRIFT: …`). Provjerava:

- red kataloga koji ima DN neke jedinice mora imati **isti** `organizationalUnitPath`;
- dva reda kataloga ne smiju dijeliti DN ni put (dupli „adopt“);
- red kataloga na putu jedinice sa **drugim** DN-om je drift (miješani namespace, W2.36c);
- eksplicitne `links` (jedinica ↔ `externalId`) — jedini način da se poslije preimenovanja povežu stari red i
  nova jedinica; nedostajući red je drift;
- `deletedDistinguishedNames` — nijedan red kataloga ne smije ostati na obrisanom DN-u (W2.37b);
- ručno unesen katalog red **bez** stabla je legitiman (manual-only katalog) i nije drift.

Helper ima **7** vlastitih testova (`catalog-mirror-invariant.spec.ts`) koji dokazuju da hvata sva tri istorijska
defekta, a koristi se na sva tri mjesta: `create-organizational-unit-from-tree.spec.ts` (novi test sa dva
uzastopna kreiranja + tvrdnja u postojećem), `update-organizational-unit.mirror.spec.ts` (rename, reparent,
adopt) i `delete-organizational-unit.mirror.spec.ts` (novi test koji drži **stanje** u nizovima, pa poslije
brisanja tvrdi da nijedan katalog red nije ostao).

## 4a. Kapija je uhvatila sama sebe (tri CI prolaza)

Kapija nije „dokazana“ tvrdnjom nego time što je prvi put **pala** na svom speku:

| Prolaz | Rezultat | Šta je kapija našla |
| --- | --- | --- |
| [`46205810421`](https://github.com/mudzy992/help-desk-enterprise/actions/runs/46205810421) | success | 27/27, ali **bez** `63`: diff je dodirnuo `.github/workflows/ci.yml`, pa je selekcija pala na smoke set — dakle popravka nije bila provjerena |
| [`46207881706`](https://github.com/mudzy992/help-desk-enterprise/actions/runs/46207881706) | failure | `63` je ušao u set (`alwaysRunSpecs`) i pao: `GET /organizational-units/tree` ne vraća `distinguishedName` |
| [`46209217097`](https://github.com/mudzy992/help-desk-enterprise/actions/runs/46209217097) | failure | sljedeća pretpostavka: poslije brisanja detalj vraća **403**, ne 404 |
| [`46211144797`](https://github.com/mudzy992/help-desk-enterprise/actions/runs/46211144797) | failure | isto i za grupu: `GET /groups/:id` poslije brisanja vraća **403** |
| [`46213002015`](https://github.com/mudzy992/help-desk-enterprise/actions/runs/46213002015) | **success** | E2E **28/28**, `63` prolazi; 9 poslova zelenih |
| [`46214597058`](https://github.com/mudzy992/help-desk-enterprise/actions/runs/46214597058) | **success** | ponovljeni prolaz poslije izmjena dokumentacije: E2E **28/28**, svi poslovi zeleni |

## 5. Acceptance (provjereno)

| Zahtjev | Dokaz |
| --- | --- |
| Nijedan write-path test ne gasi audit politiku | guard `check-audit-policy-mocks` zelen nad 71 konvertovanim spekom; test guarda **8** |
| Vraćanje stare allowliste obara testove (kapija hvata defekt) | ručna proba: `schema(['before'])` ⇒ 4 speka grupa padaju sa `AUDIT_METADATA_FIELD_NOT_ALLOWED:group.deleted:dependencies` |
| Svaka mutirajuća ruta ima test koji tvrdi uspjeh, ili je u baseline-u sa razlogom | `check-route-test-coverage` **137/350** pokriveno, baseline **213**, kritične rute **6/6** pokrivene |
| Brisanje grupe je dokazano **uspjehom** (204, pa nije u listi) | `e2e/tests/63-groups-ou-lifecycle.spec.ts` |
| Brisanje OU je dokazano **uspjehom** (`{warnings}`, nestaje iz stabla, katalog red očišćen) | isti spec (`unitIsInTree`) |
| Izmjena OU radi kroz stablo bez kataloškog reda, DN se izvodi | isti spec (koraci 1–2) + `update-organizational-unit.mirror.spec.ts` |
| Izmjena `groups/`, `organizational-units/`, `directory-sync/`, `audit-log/` pokreće `63` | `e2e-spec-selection.test.mjs` **14/14**; ovaj PR: fallback `01,02,03,15,22,54,`**`63`** |
| `63` se vozi i kada je diff širi od `maxMappedSpecs` | `alwaysRunSpecs` + test „the lifecycle spec always runs, even when the diff is wide“ |
| Katalog-mirror se ne razilazi ni na create, ni na update, ni na delete | `catalog-mirror-invariant.spec.ts` **7** + tvrdnje u tri lifecycle speka |
| Nema novih migracija ni promjena javnog ugovora | nema izmjena u `prisma/`, kontrolerima, DTO-ima |

## 6. Šta ovaj paket ne tvrdi

- **Ne tvrdi da je 213 rupa prihvatljivo.** Baseline je dug sa rokom, ne dozvola: guard pada na svaku novu rupu,
  a broj se vidi u svakom CI logu. Najveći dug je u `tickets` (25), `services` (22), `install` (18),
  `problems` (16), `assets` (14) i `knowledge-base` (14).
- **Ne tvrdi da detektor pokriva svaki oblik poziva.** Statička analiza traži pojavu putanje u test fajlu sa
  pokazateljem uspjeha; dinamički sastavljena putanja ili helper koji skriva `requestJson` **neće** biti
  prepoznati (zato baseline i postoji kao eksplicitna lista, a ne procjena).
- **Ne pokreće E2E u ovom paketu lokalno** (nema stack-a): spec je pisan po postojećim helperima (`ApiClient`,
  `readE2EEnvironment`) i pokreće ga CI E2E posao; lokalni dokaz su unit/integration slojevi i guardovi.
- **Ne uvodi audit politiku za nove akcije** niti mijenja allowliste — samo mjeri da se postojeća politika
  izvršava u testovima.
- Ne dira `BA-organizational-units-03` (stale-snapshot rewrite), `-04` (DB case identitet), `-05`, `-06`.

## 7. Dokazi lokalno

Backend je pokrenut **modul po modul** (sandbox ima 2 jezgra i ~2 GB slobodne memorije, pa jedan `jest` prolaz nad
cijelim repoom OOM-uje; CI to radi sharded). Ukupno **1.013 suite / 6.087 testova zeleno** (ostalo `skipped`):

| Batch | Suite | Testova |
| --- | --- | --- |
| `users` + `groups` + `directory-sync` + `organizational-units` + `test-support` | 89 | 448 |
| `announcements` + `changes` + `assets` + `audit-log` + `authentication` + `authorization` + `rbac` | 188 | 1.201 |
| `tickets` + `sla` + `services` + `service-catalog` + `service-onboarding` + `policy-packs` + `settings` + `setup-checklist` + `teams` + `templates` | 272 | 1.474 |
| `install` | 54 | 277 |
| `knowledge-base` + `notifications` | 77 | 477 |
| `on-call` + `privacy` + `problems` | 78 | 513 |
| `integration-queue` + `ops-health` | 34 | 299 |
| `status-page` | 10 | 71 |
| `edge-extension` | 2 | 9 |
| `reports` + `routing` + `search` + `security` + `security-audit-webhook` + `observability` + `health` + `inbound-email` + `branding` + `change-log` + `config-versioning` + `docs` + `websocket` | 148 | 978 |
| `common` + `cli` + root (`app.module`, `worker.*`, `scheduled-jobs.wiring`) | 61 | 340 |

Dva speka su pala **jednom** u velikom batchu pod pritiskom na CPU/memoriju, a prolaze samostalno i u ponovljenom
batchu (`changes-cab-routing.spec.ts` **7/7**, `install-steps.controller.spec.ts` **3/3**, `install` **54/277**) —
prijavljeno kao flake, ne kao regresija; CI ih vrti svježe.

Novi/izmijenjeni spekovi ovog paketa: `catalog-mirror-invariant` **7**, `update-organizational-unit.mirror` **5**,
`delete-organizational-unit.mirror` **5**, `create-organizational-unit-from-tree` **8** (7 + 1 novi),
`organizational-units` ukupno **19 suite / 105 testa**.

Guardovi: `check-audit-policy-mocks` **OK** (71 spek), `check-route-test-coverage` **OK** (137/350, baseline 213),
`check-api-error-i18n`, `check-client-neutral`, `check-env-example`, `check-backend-findings` (**698/698**, 366
zatvoreno / 332 otvoreno), `check-docs-content` (**32** stranice, **8** prevoda) — zeleni.
`node --test scripts/check-audit-policy-mocks.test.mjs` **8/8**, `scripts/check-route-test-coverage.test.mjs`
**9/9**, `scripts/e2e-spec-selection.test.mjs` **12/12**.

CI [`46213002015`](https://github.com/mudzy992/help-desk-enterprise/actions/runs/46213002015) **success** — 9 poslova zelenih, E2E **28/28** (27 smoke/RBAC + `63-groups-ou-lifecycle`).

`npx tsc -p tsconfig.json --noEmit` u ovom okruženju **OOM-uje** (~1.9 GB heap) — tipovi su provjereni kroz
`ts-jest` u svakom pokrenutom speku i kroz `nest build` u CI-ju; `src/test-support` je zato isključen iz
`tsconfig.build.json` (kao i ostali test-helpers).
