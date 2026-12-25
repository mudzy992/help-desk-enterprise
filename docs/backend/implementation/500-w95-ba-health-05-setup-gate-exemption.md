# W9.5 — BA-health-05: setup-gate izuzeće za worker probe

**Paket:** W9.5 — `BA-health-05` (P2)<br>
**Status:** zatvoreno nakon PR CI/Perf, mergea i post-merge deploy/E2E acceptancea<br>
**Kod:** PR head `373bac04fe591638b4a61a26b1bc546aa7bf548d`; PR #237 merged u `master` kao `0a4ecff63c7945f50092c79856e60a3a9056df81`<br>
**Grana / PR:** `arena/a3b25910-help-desk-enterprise`; [PR #237](https://github.com/mudzy992/help-desk-enterprise/pull/237) merged<br>
**CI:** PR CI [`51292156480`](https://github.com/mudzy992/help-desk-enterprise/actions/runs/51292156480) i Perf [`51292156535`](https://github.com/mudzy992/help-desk-enterprise/actions/runs/51292156535) — oba success; post-merge CI [`51297702772`](https://github.com/mudzy992/help-desk-enterprise/actions/runs/51297702772) — success, deploy wait i mapirani E2E prošli<br>
**DB migracije:** nema

## Nalaz i granica paketa

`InstallSetupGuard` je globalni `APP_GUARD`. Prije W9.5 allowlist je izuzimala `GET /health` i `GET /health/ready`, ali ne i `GET /health/worker`. Tokom nedovršenog setupa worker monitor je zato mogao dobiti `SETUP_REQUIRED`; pri DB outageu guard je mogao odgovoriti `SETUP_DATABASE_UNAVAILABLE` prije nego što controller pročita Redis heartbeat.

Ovaj paket ne mijenja semantiku health controller-a, Redis heartbeat-a, stale threshold-a niti startup vezu prema PostgreSQL-u. Cilj je da health GET rute zaobiđu **čitanje setup stanja**. `/health/ready` i dalje može vratiti vlastiti 503 kada njegov DB readiness probe ne uspije; worker probe i dalje zavisi od postojećeg Redis MGET signala i vraća 503 kada je heartbeat nevažeći/zastario ili Redis nije dostupan.

## Promjena

- Dodan je `workerPath: '/health/worker'` u `installSetupAllowlist`.
- `isInstallSetupExemptRequest` sada izuzima tačan health path za postojeću health metodu `GET`. Postojeća normalizacija uklanja query string prije poređenja; slične rute i write metode ne postaju izuzeci.
- `InstallSetupGuard` se i dalje registruje globalno kroz `APP_GUARD`; allowlist provjera se izvršava prije `InstallSetupService.readCompletedAt()`. Produkcijski controller/startup wiring nije promijenjen.
- Worker kontroler i prag ostaju nepromijenjeni: signal dolazi iz postojećeg Redis heartbeat MGET-a (`workerHeartbeatRedisKey`, `workerHeartbeatStaleSecondsRedisKey`), bez Prisma poziva i bez izlaganja sirove greške.

## Red/green i lokalni dokaz

- Prije produkcijske izmjene novi regresijski testovi su pali: `GET /health/worker` je tokom simuliranog DB outagea odbijen setup-gate izuzetkom, a worker putanja s query stringom nije bila na allowlisti.
- Nakon izmjene fokusirani endpoint/guard skup prolazi: **6 suiteova / 34 testa**. Pokriveni su exact-path/query/method ugovor, guard bez setup DB čitanja za sve tri health rute, odbijanje `POST /health/worker`, HTTP dispatch kroz pokrenutu Nest aplikaciju i globalni `APP_GUARD` provider. Dodatno, produkcijski `AppModule` startup/wiring spec prolazi **1 suite / 2 testa**. Komande:

  ```bash
  cd backend
  npm test -- --runInBand --runTestsByPath src/modules/health/health.setup-gate.spec.ts src/modules/health/health.controller.spec.ts src/modules/install/is-install-setup-exempt-request.spec.ts src/modules/install/install-setup.guard.spec.ts src/modules/install/enforce-install-setup-gate.spec.ts src/common/global-http-policy/global-http-policy.module.spec.ts
  npm test -- --runInBand --runTestsByPath src/app.module.spec.ts
  ```
- HTTP/startup test vrši zahtjeve prema `/health`, `/health/ready` i `/health/worker` u dva odvojena stanja. Kada setup nije dovršen, a health DB je dostupan, sve tri rute odgovaraju **200**. Tokom DB outagea, liveness ostaje **200**, readiness vraća vlastiti **503** sa `checks.database=fail` i `checks.redis=ok` (ne setup-gate odgovor), a worker ostaje **200** uz svjež Redis heartbeat. `InstallSetupService.readCompletedAt()` nije pozvan ni u jednom scenariju; tijela odgovora ne sadrže setup-gate kod niti interni DB host.
- Dodatni worker controller testovi potvrđuju da se čitaju ista dva Redis ključa, da se Prisma ne zove i da Redis outage i dalje daje sanitizovan **503** bez hosta/tajne. Zastarjeli i nevažeći heartbeat testovi zadržavaju postojeći fail/503 ugovor.
- `npm run build` (`nest build`) — prošao.
- `npm run lint` (`eslint . --max-warnings=0`) — prošao, bez upozorenja.
- `npm run wiring:check` — prošao: **99 controllera / 642 rute**; health ruta wiring nije promijenjen.
- W9.5 acceptance closeout: `npm run audit:traceability` — prošao: **700/700**, **487 zatvoreno / 213 otvoreno**, registar usklađen; `npm run audit:traceability:test` — **24/24 passed**.
- Docs guard `node scripts/check-docs-content.mjs` — prošao: **32 stranice / 8 prevoda / 10 provjera**; guard testovi — **9/9 passed**.
- `git diff --check` — prošao nakon završetka dokumentacije.

HTTP test starta pravu Nest aplikaciju i koristi stvarni guard/controller, ali ubrizgava testne Prisma/Redis providere. Ne testira `PrismaService.onModuleInit()` konekciju niti dokazuje da produkcijski API proces može bootstrapovati bez PostgreSQL-a: `PrismaService` i dalje poziva `$connect()` pri inicijalizaciji modula. Test dokazuje ponašanje ruta u već pokrenutom procesu kada se setup/health DB poziv odbije. PR CI je izvršio stvarni PostgreSQL/Redis integration suite i prošao, ali to nije direktan test W9.5 health/setup-gate DB-outage scenarija; taj specifični HTTP test koristi kontrolisane provider overrides. Post-merge CI je izvršio mapirane E2E critical flows nakon deploy gatea, ali nije dodat zaseban browser spec/dispatch za health worker niti puni nightly E2E. W9.5 ne mijenja Redis protokol, ključeve ili timeout/cancellation mehanizam.

## CI i status prihvatanja

- PR CI [`51292156480`](https://github.com/mudzy992/help-desk-enterprise/actions/runs/51292156480) je **success**. Backend PostgreSQL + Redis integration prošao je za **27m58s**; backend build/test, Docs guard, frontend build/test, backend container + supply chain, E2E critical flows (**11m7s**) i CI gate također su prošli. Pomoćni inventory/repair i E2E install-wizard poslovi bili su `skipped` po uslovima workflowa.
- Perf smoke [`51292156535`](https://github.com/mudzy992/help-desk-enterprise/actions/runs/51292156535) je **success** (**7m51s**); svi k6 CI pragovi i query-budget provjera prošli su.
- [PR #237](https://github.com/mudzy992/help-desk-enterprise/pull/237) na head SHA-u `373bac04fe591638b4a61a26b1bc546aa7bf548d` merged je u `master` kao [`0a4ecff63c7945f50092c79856e60a3a9056df81`](https://github.com/mudzy992/help-desk-enterprise/commit/0a4ecff63c7945f50092c79856e60a3a9056df81).
- Post-merge master CI [`51297702772`](https://github.com/mudzy992/help-desk-enterprise/actions/runs/51297702772) je **success**. Backend build/test, Docs, frontend i container/supply-chain prošli su. PostgreSQL + Redis job je u ovom push runu bio `skipped` po change-scopeu; stvarni integration acceptance je iz PR CI-ja iznad. E2E critical flows prošao je za **11m15s**, a prije browser testova uspješno je prošao `Wait for the merged revision to be deployed` gate za očekivani merge SHA (health commit ili, prema skriptnom ugovoru, post-merge process start time).
- `BA-health-05` je **zatvoreno (W9.5)** u audit tabeli i sinhronizovanom planu/registaru. Deployment dokaz se odnosi na konfigurirani E2E target koji provjerava post-merge workflow; ne tvrdi se zasebna production-console provjera.

## Dokumentacija

Acceptance closeout ažurira audit 39 (§8, §14–15), W9.0 paketni plan 495, `EXECUTION-PLAN-REMAINING.md` (W9.5 matrica, zbir i sljedeći paket), `BACKEND-FINDINGS-REGISTER.md`, `backend-findings-plan.json`, `BACKEND-IMPLEMENTATION-MASTER-PLAN.md`, audit README i [historijski ledger](../EXECUTION-PLAN-HISTORY.md).

## Rizik i sljedeći korak

Ostaje granica dokaza: W9.5-specifični DB-outage HTTP test koristi kontrolisane Prisma/Redis providere i ne dokazuje bootstrap procesa bez PostgreSQL-a; PR integration suite je stvaran PG/Redis acceptance, ali nije direktna W9.5 outage provjera. Nema migracije, promjene UI-ja ili promjene Redis ključa/praga.

**Sljedeći paket u trenutku W9.5 closeouta:** **W9.6 — `BA-health-06` (P2)** — provjera spremnosti mora dokazati kompatibilnost sheme/migracija i potrebnih aplikacijskih upita; zatvoren je kasnije u W9.6. W9.11–W9.15 su kasnije zatvoreni; sljedeći nezapočeti paket je W9.16 (`BA-obs-02`, P1). Prije implementacije ponoviti Fazu 0 prema [živom handoffu](../EXECUTION-PLAN-REMAINING.md).
