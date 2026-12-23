# W9.5 — BA-health-05: setup-gate izuzeće za worker probe

**Paket:** W9.5 — `BA-health-05` (P2)<br>
**Status:** implementacija i lokalni dokaz su spremni; nalaz ostaje otvoren do CI acceptancea<br>
**Radni osnov:** lokalni radni skup zasnovan na `aa3197777e3b11a133bf7637715f470e0cfc8623`; promjene ovog paketa nisu commitovane<br>
**Grana / Arena status:** `arena/a3b25910-help-desk-enterprise` / `pr_open` (prema aktuelnom Arena kontekstu)<br>
**CI:** nije pokrenut; nema W9.5 run ID-ja<br>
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
- `npm run audit:traceability` — prošao: **700/700**, **486 zatvoreno / 214 otvoreno**, registar usklađen; `npm run audit:traceability:test` — **24/24 passed**.
- Docs guard `node scripts/check-docs-content.mjs` — prošao: **32 stranice / 8 prevoda / 10 provjera**; guard testovi — **9/9 passed**.
- `git diff --check` — prošao nakon završetka dokumentacije.

HTTP test starta pravu Nest aplikaciju i koristi stvarni guard/controller, ali ubrizgava testne Prisma/Redis providere. Ne testira `PrismaService.onModuleInit()` konekciju niti dokazuje da produkcijski API proces može bootstrapovati bez PostgreSQL-a: `PrismaService` i dalje poziva `$connect()` pri inicijalizaciji modula. Test dokazuje ponašanje ruta u već pokrenutom procesu kada se setup/health DB poziv odbije. Nije pokrenut stvarni PostgreSQL/Redis outage integration suite; W9.5 ne mijenja Redis protokol, ključeve ili timeout/cancellation mehanizam. Zaseban browser E2E/dispatch nije pokrenut.

## CI i status prihvatanja

Nijedan W9.5 CI, PR workflow, Perf ili E2E dispatch nije pokrenut u ovom koraku. Lokalni testovi/build/lint/wiring nisu CI dokaz. `BA-health-05` zato ostaje **otvoreno** u auditu i generisanom planu; promjena nije predstavljena kao CI-prihvaćena niti kao završeno zatvaranje.

## Dokumentacija

Ažurirani su audit 39 (§8, §14–15), W9.0 paketni plan 495, `EXECUTION-PLAN-REMAINING.md` (W9.5 matrica i živi ledger), `BACKEND-FINDINGS-REGISTER.md`, `backend-findings-plan.json`, `BACKEND-IMPLEMENTATION-MASTER-PLAN.md` i [historijski ledger](../EXECUTION-PLAN-HISTORY.md). Nalaz ostaje otvoren dok ne postoji prihvatljiv CI acceptance dokaz.

## Rizik i sljedeći korak

Ostaju CI acceptance i stvarni PostgreSQL/Redis integration dokaz. Lokalni HTTP test potvrđuje granicu setup-guard/controllera, ali ne zamjenjuje provjeru deployment okruženja niti procesnog bootstrap-a bez baze. Nema migracije, promjene UI-ja ili promjene Redis ključa/praga.

**Sljedeći paket:** **W9.5 — `BA-health-05` (P2)** — završiti CI acceptance i statusno zatvaranje prije prelaska na W9.6.
