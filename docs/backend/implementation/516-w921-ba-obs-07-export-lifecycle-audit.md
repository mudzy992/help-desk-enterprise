# W9.21 — `BA-obs-07` (P2): audit životnog ciklusa support-bundle izvoza

## Ishod

**Zatvoreno — `BA-obs-07`** nakon mergea PR-a [#260](https://github.com/mudzy992/help-desk-enterprise/pull/260) na `master` kao [`c7fd7774ef31e3fccc780caa2c00523ea28ddfb2`](https://github.com/mudzy992/help-desk-enterprise/commit/c7fd7774ef31e3fccc780caa2c00523ea28ddfb2). PR #260 je zajedno sadržao W9.20 testni ugovorni ispravak i W9.21 lifecycle auditing; nema migracije. Korisnik je potvrdio da je nakon mergea uspješno završen Coolify produkcijski redeploy.

## Promjena

- Audit `support_bundle.export_started` bilježi se prije čitanja sadržaja arhive. Završni generation događaji razlikuju uspjeh, neuspjeh i prekid.
- Preuzimanje prvo bilježi `support_bundle.export_download_started`; ako taj upis ne uspije, arhiva se ne šalje. Poslije streama bilježe se završetak, bajtovi i trajanje; stream greška je failed, a prekid klijenta interrupted. Cleanup se izvršava na svim izlazima.
- Događaji ostaju odvojeni: `support_bundle.export`, `_export_started`, `_export_failed`, `_export_interrupted`, `_export_download_started`, `_export_downloaded`, `_export_download_failed` i `_export_download_interrupted`.
- Ograničeni razlozi greške su `generation_failed`, `generation_timed_out`, `state_transition_failed`, `download_stream_failed`, `download_timed_out` i `download_audit_failed`. Operativni log/audit metadata ne sadrže sirove DB/driver greške. Request store validira kanonske statuse, uključujući `INTERRUPTED`.
- Audit action schema/compatibility registri, backend/frontend prikazi akcija i en/bs prevodi su sinhronizovani. Spec 64 provjerava uspješan export/download i pripadajući lifecycle audit.

## Dokazi i granice

| Gate | Potvrđen rezultat |
|---|---|
| Fokusirani lokalni testovi | Observability/audit fokus: **209 passed / 10 skipped**; završni fokusirani backend Jest: **46 passed / 1 skipped**; isolated-integration runner: **36/36**; E2E helper/unit suite: **61/61**; frontend audit/i18n: **16/16**. Targeted lint, backend wiring, E2E TypeScript, locale JSON/parity, traceability i `git diff --check` prošli su. Lokalni DB/Redis integration nije pokrenut jer servisi nisu bili dostupni. |
| PR CI [`52732440468`](https://github.com/mudzy992/help-desk-enterprise/actions/runs/52732440468) | Prošao je nakon rerun-a E2E joba; Backend build/test, PostgreSQL + Redis integration, Frontend build/test, container/supply chain, Docs guard, E2E critical flows i CI gate su passed. |
| Perf [`52732440519`](https://github.com/mudzy992/help-desk-enterprise/actions/runs/52732440519) | Passed. |
| Post-merge master CI [`52740686851`](https://github.com/mudzy992/help-desk-enterprise/actions/runs/52740686851) | Na merge SHA `c7fd7774ef31e3fccc780caa2c00523ea28ddfb2` prošao je, uključujući uspješan merged-revision deploy-wait i E2E **28 passed / 0 failed / 0 flaky / 0 skipped**. Korisnik je potvrdio da je merge-triggered Coolify produkcijski redeploy uspješno završen. Taj mapped run **nije spec-64 acceptance**: isti selector, pokrenut nad tačnim merge diffom, vraća fallback `01,02,03,15,22,54,63` zbog nepokrivenih frontend locale/audit-label putanja; spec 64 nije u tom skupu. E2E run je imao i runner `/health` probe timeoute, ali nije prijavio testni failure. |
| Spec-64 acceptance na merged master SHA-u [`52744563996`](https://github.com/mudzy992/help-desk-enterprise/actions/runs/52744563996) | Workflow dispatch je ciljao `specs=64`, `retries=0` na `master` SHA `c7fd7774ef31e3fccc780caa2c00523ea28ddfb2`. E2E annotation potvrđuje **1 passed / 0 failed / 0 flaky / 0 skipped**; preflight i disposable-target attestation passed. Dispatch workflow-a preskače zasebni merged-revision deploy-wait, pa ovaj run sam ne potvrđuje deployment-SHA; uspješan produkcijski redeploy nakon PR #260 mergea potvrđen je zasebno. Spec 64 jeste izvršen na merge-commit checkoutu i prošao je bez retryja. |

PR CI je integration acceptance dokaz; post-merge PG+Redis job je preskočen po push-scope pravilima. Nakon mergea PR #260, korisnik je potvrdio uspješan Coolify produkcijski redeploy; post-merge CI `52740686851` uspješno je čekao merged-revision deploy. Ciljani spec-64 dispatch `52744563996` sam nije deployment potvrda jer je njegov deploy-wait skipped; on ostaje zaseban testni dokaz na master merge SHA-u. Mapped post-merge run `52740686851` se ne predstavlja kao da je izvršio spec 64.

## Sljedeći paket

Sljedeći paket po planu je **W9.22 — `BA-obs-08` (P2)**: potvrditi da GET/list/prefetch ne pokreću export ili approval side effect, da su mutacije eksplicitni POST i da CSRF/origin granica ima acceptance dokaz.
