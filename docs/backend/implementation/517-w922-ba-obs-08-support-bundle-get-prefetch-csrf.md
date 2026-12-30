# W9.22 — `BA-obs-08` (P2): support-bundle GET/prefetch i CSRF ugovor

## Status

**Implementacija je spremna; nalaz još nije zatvoren.** W9.18 je uklonio legacy `GET /support-bundle`. W9.22 dodaje backend HTTP contract test, frontend API/UI regresije i proširuje spec 64 da potvrdi da GET/prefetch ne mijenja request/approval/export stanje i da cookie-session POST zahtijeva dopušten origin. Zatvaranje ostaje uslovljeno mergeom na `master`, zelenim CI-jem i provjerom merge-triggered redeploy outcomea. Nema Prisma promjene ni migracije.

## Ugovor i promjene

- `GET /support-bundle/requests` je jedini preostali support-bundle GET: vraća otvorene zahtjeve, ima `Cache-Control: no-store` i ne poziva `requestExport`, `approveExport` ni `downloadApprovedExport`. Redis listanje može očistiti istekle ID-eve iz indeksne liste; to je ograničeni expiry bookkeeping, a ne stvaranje/odobravanje/izvoz zahtjeva.
- `GET /support-bundle`, `GET /support-bundle/requests/:requestId/approve` i `GET /support-bundle/requests/:requestId/download` nemaju registrovanu rutu i vraćaju 404. Prefetch zaglavlja (`Purpose`, `Sec-Purpose`, `Sec-Fetch-*`) ne mijenjaju routing niti pretvaraju GET u komandu.
- CORS `OPTIONS` preflight za tri POST komande vraća 204 za tačan konfigurisan origin, uz credentials CORS ugovor, i ne poziva nijedan support-bundle command handler.
- Request, approval i one-time download ostaju isključivo `POST /support-bundle/requests`, `POST /support-bundle/requests/:requestId/approve` i `POST /support-bundle/requests/:requestId/download`.
- Za browser/cookie sesiju, `SessionAuthenticationGuard` odbija svaki od ta tri POST-a bez `Origin` zaglavlja ili sa stranim originom kao **403 `FORBIDDEN_ORIGIN`**, prije poziva handlera. Tačan origin iz `CORS_ORIGIN` prolazi. POST dozvole i dalje zahtijevaju postojeću session/role/permission i step-up/four-eyes politiku; ovaj paket ih ne slabi niti zaobilazi.
- Frontend kartica pri mountu i ručnom refreshu čita samo listu. API contract test pin-uje listu kao default GET, a zahtjev, odobrenje i download kao eksplicitne POST-e.
- `ApiClient` dobija per-request origin override samo radi negativnog E2E dokaza za missing/foreign origin; uobičajeni cookie-session POST-i nastavljaju slati `appOrigin`. CI selector za izmjene ovog helpera eksplicitno bira spec 64 (uz spec 47 kada se mijenja sama selector mapa), tako da fallback smoke skup ne može preskočiti W9.22 test.

## Testni dokaz (prije PR acceptancea)

| Sloj | Rezultat |
|---|---|
| Backend HTTP contract + controller/service/session guard | **4 suitea / 32 testa passed**; novi `support-bundle.http-contract.spec.ts` je **6/6**. Stvarni Nest HTTP server provjerava prefetch GET, 404 za GET command putanje, OPTIONS bez side-effecta, missing/foreign-origin odbijanje za sve tri komande i prihvatanje configured-origin POST-a. |
| Cijeli observability unit fokus | **14 suiteova / 85 testova passed**; **4 integration suitea / 6 testa skipped** jer lokalni PostgreSQL/Redis integration env nije podešen. Skipovi nisu acceptance za integraciju. |
| Frontend API + admin card | **2 fajla / 7 testova passed**; API sloj provjerava GET/POST bindinge, a kartica mount/refresh testira da lista ne šalje zahtjev/odobrenje/download. |
| Build/lint/wiring/docs | `nest build`, backend `eslint . --max-warnings=0`, frontend `tsc -b && vite build`, frontend `eslint .`, `wiring:check` (**99 controllera / 645 ruta**), traceability (**700/700; 503 zatvoreno / 197 otvoreno**) + traceability guard tests (**24/24**), docs guard (**32 stranice / 8 prevoda / 10 provjera**) i docs testovi (**9/9**) prošli. |
| E2E helper/typecheck | `e2e/tsconfig.json` typecheck i offline Playwright unit/helpers **61/61** prošli. Spec 64 sada testira prefetch i stanje requesta prije/poslije GET-a, 404 legacy/GET-command putanja, missing/foreign-origin odbijanje na POST request/approval/download i nastavak eksplicitnog uspješnog POST lifecyclea. |
| Lokalni E2E execution | Nije pokrenut: lokalni sandbox nema konfigurisan i attestovan disposable target; global setup može mijenjati testno okruženje. Ovo nije E2E pass. Spec 64 mora proći na CI/disposable targetu prije zatvaranja. |

## Faza 0 i granice

- W9.21 merge baseline je na `master` kao `bd12c4b4fd8b15c2f1f7f5c6a631c041aea23717` (docs-only merge iznad product mergea `c7fd7774ef31e3fccc780caa2c00523ea28ddfb2`). Post-merge product CI [`52740686851`](https://github.com/mudzy992/help-desk-enterprise/actions/runs/52740686851) je prošao; spec 64 je zasebno prošao 1/1 bez retryja u [`52744563996`](https://github.com/mudzy992/help-desk-enterprise/actions/runs/52744563996) na product merge SHA-u. Ti rezultati su samo W9.21 baseline, ne W9.22 acceptance.
- Historijski scheduled CI [`52704073539`](https://github.com/mudzy992/help-desk-enterprise/actions/runs/52704073539) ostaje neuspješan (132 passed / 1 failed / 1 flaky / 2 skipped) i nije predstavljen kao zeleni baseline. W9.21 acceptance je zasebno imao zeleni merge-triggered run i spec-64 rezultat.
- Nema DB šeme, migracije, nove rute ni produkcijske promjene u W9.22; paket pooštrava dokaz ugovora koji već provodi session guard i postojeće route bindinge.

## Merge acceptance koji još nedostaje

Da bi `BA-obs-08` prešao u `zatvoreno`, zabilježiti PR CI/Perf (uključujući ciljane E2E uslove), merge SHA, post-merge CI deploy-wait i rezultat, ciljano spec-64 izvršenje na merge SHA-u sa disposable-target attestation, te stvarni Coolify redeploy outcome. Ako CI ili redeploy ne prođe, zabilježiti neuspjeh i ne zatvarati nalaz. Nakon tih provjera sinhronizovati audit, registar, generisani plan, master plan, history ledger i ovaj paket.

**Sljedeći paket nakon prihvaćanja:** **W9.23 — `BA-obs-09` (P2)**, retention maksimumi i efektivna politika zadržavanja.
