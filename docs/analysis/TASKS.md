# TASKS — Service Desk (enterprise MVP)

Pravilo: uvijek radi SAMO stavku označenu `[~] IN PROGRESS`. Kad je gotova, označi `[x]`, commituj, i tek onda otvori **novi chat** za sljedeću stavku.

Scope: `RAW_PROJECT.md` (IN lista) + `.cursor/docs/00-mvp-scope.md`. `TASKS.md` je raspored, ne smije izbaciti RAW IN stavke.
UI: `Master UI-UX Design Constitution.md`. Frontend stack: React Vite (ne Next.js).

Ukloni `mobile/` u Fazi 0. Infra: `.cursor/docs/05-infra-coolify.md`. `.cursor/docs/01-domain-model.md` je polazni skeč — Prisma šema se **proširuje** na RAW enterprise modele (forme, SLA, confidential, queue, config versions, …).

---



## Faza 0 — Repo + walking skeleton

- [x] Ukloni `mobile/` i sve reference (RAW: nije dio projekta)
- [x] NestJS + Prisma 7 + PostgreSQL; prva migracija (enterprise šema, Coolify `DATABASE_URL`)
- [x] React (Vite) + Tailwind + shadcn; app shell po Constitution + `.cursor/docs/theme.md`
- [x] i18n infrastruktura (BS default, EN fallback)
- [x] Settings registry skeleton (public/private + secret handling). *W3.56 (`BA-settings-06`, [462](../backend/implementation/462-w356-ba-settings-06-redaction-sentinel.md)):* `[REDACTED]` nije vrijednost — marker se odbija na upisu (`SETTING_VALUE_RESERVED`), a upis je komanda `replace`/`clear`/`unchanged` sa `delete` zapisom u change logu.
- [x] Socket.IO gateway skeleton (auth handshake)
- [x] Redis/BullMQ klijent + worker entry (`dist/src/worker.js`); compose servis `worker`
- [x] Root `.env.example` usklađen; bez `.env` u gitu



## Faza 1 — Identitet, OU, RBAC

- [x] Auth provider: `local` | `entra_ad` (isti claims/permission tok, bez `if (test)` u domenu); SuperAdmin uvijek `isLocalOnly`
- [x] OU tree (DN/OU path) + CRUD/tree query; mapiranje korisnika
- [x] AD sync provider stub; dev read `manual_only` (throttle + cache + scope)
- [x] Entra/MSAL kao kasniji provider (isti permission tok)
- [x] Granular permissions + scopes (OU/service) + RoleGuard / OuAccessGuard
- [x] Shadow permission check (preview impact)
- [x] Policy packs (IT / HR / Finance defaults)
- [x] Read-only mode za admin module



## Faza 2 — Katalog, forme, routing

- [x] Service catalog + lifecycle (`DRAFT` / `ACTIVE` / `DEPRECATED`)
- [x] Availability status + downtime scheduling (create ostaje non-blocking)
- [x] Schema-driven forme + form versioning (`formVersionRef` na tiketu)
- [x] Service onboarding wizard (servis → forma → routing → SLA → approvals)
- [x] Routing tabela `(originUnit + service) → group` + parent fallback + unrouted queue + coverage UI
- [x] Ažuriraj `.cursor/docs/02-routing-logic.md` (auto-assign i unrouted su IN)
- [x] Change log (reason + diff) za settings i routing. *W3.57 (`BA-settings-07`, [463](../backend/implementation/463-w357-ba-settings-07-settings-request-correlation.md)):* svaka izmjena postavke ima **jedan** `requestId` kroz API odgovor, change-log red (i `delete`) i realtime događaj; CLI paket nosi jedan id za sve ključeve. *W3.58 (`BA-settings-08`, [464](../backend/implementation/464-w358-ba-settings-08-dependent-reset-history.md)):* reset zavisnog ključa ima **svoj** zapis (`causationId` → roditeljski red, `causedBy`/`batchId` u diffu), pa upit po tom ključu vraća aktera, razlog i vezu. *W3.59 (`BA-settings-09`, [465](../backend/implementation/465-w359-ba-settings-09-settings-revision-etag-preview-token.md)):* registry čitanje nosi **reviziju** (`ETag`), upis je uslovljen (`If-Match`), a potvrda resetovanja zavisnih nosi **token pregleda** — stale revizija ili stale plan padaju bez ijednog upisanog reda.



## Faza 3 — Install wizard (first-run)

Spec: `.cursor/docs/04-install-wizard.md` + matrica `install-wizard`. Nije service onboarding.

- [x] Gate: dok nije `private.install.completedAt` → `/install` i API `503 SETUP_REQUIRED`
- [x] Korak SuperAdmin: uvijek lokalni user (`isLocalOnly`), password hash u User, break-glass login ostaje i uz AD
- [x] Korak prijava: `local` | `entra_ad` (+ AD/Entra polja ako AD)
- [x] Korak SMTP: switch + secret postavke; OFF forsirano gasi email addon
- [x] Korak seed: min 1 OU, 1 fallback grupa, 1 servis + routing na tu grupu
- [x] Korak dodaci: switch katalog (SLA, email, Edge, Teams stub, CSAT, auto-assign, …)
- [x] Zaključavanje wizarda nakon complete; dalje samo Settings. Change log `install_wizard`



## Faza 4 — Ticketing workspace

- [x] Ticket CRUD + state machine guards + impact/urgency → priority
- [x] Group inbox + preuzimanje; auto-assign Least Busy / Round Robin
- [x] Participants + message types + chat/audit + time tracking
- [x] Attachments (MIME/ext allow-list, size, disk) + classification inheritance
- [x] KB CRUD + intercept + feedback ranking + ownership/review cycle
- [x] Frontend: create / list / detail / inbox po Constitution (KB intercept obavezan)



## Faza 5 — Tokovi i governance

- [x] Approvals (1–3 servisa): Pending Approval → approve/reject
- [x] Waiting-for-user automatika + reopen policy
- [x] Ticket split (parent/child) + bulk akcije (bez bulk close) + saved views
- [x] Close codes + smart required fields + PII/secret redaction
- [x] Confidential ACL + break-glass + safe logging
- [x] Anti-loop / anti-spam guardrails
- [x] CSAT + auto-archive closed tickets



## Faza 6 — SLA

- [x] BH kalendari + SLA profili/rules (CRUD + change log)
- [x] Response/resolution timeri, pause (waiting-for-user, pending-approval)
- [x] SLA breach detekcija + escalation događaj (audit/change-log; pause-aware)
- [x] Overdue UI badge/filter
- [x] Seed startnih profila iz RAW (INCIDENT, ACCESS, STANDARD_REQUEST, FINANCE, HR)



## Faza 7 — Notifikacije, realtime, queue

- [x] In-app notifications (list, unread, mark-as-read)
- [x] Email kanal (O365, internal-only) kroz settings + templates
- [x] Socket.IO: ticket/chat, notifications, settings
- [x] Durable integration queue (BullMQ + Redis worker; Postgres job red + DLQ + admin retry)
- [x] Teams stub (feature flag, bez delivery-a)



## Faza 8 — Admin ops i izvještaji

- [x] Config versioning + dry-run/validate + shadow mode + rollback
- [x] Audit export (CSV/JSON) + tamper-evident hash chain
- [x] Support bundle + requestId logging
- [x] Report packs + bottleneck dashboard + pretraga (KB + tickets)
- [x] DR: backup/restore dokument + restore drill checklist
- [x] Frontend admin: routing, SLA, catalog, permissions, queue, config versions



## Install Wizard v2 (iz `.cursor/plans/install-wizard-v2`)

F0–F6 su završeni, commitovani i spojeni u `master`: registry i paketi, Minimum/Standard/Full sadržaj, Aurora shell, provisioning, ready ekran, post-install checklist i zaseban E2E projekat. Detalji i dokazi: `.cursor/plans/install-wizard-v2/HANDOFF.md` i `audit/frontend/11-install.md`.

- [x] IN11: relevantna polja imaju `aria-describedby`; fokus pri promjeni ide na naslov koraka.
- [x] IN18: install ključevi nose `writePolicy: 'workflow'`; registry ih označava „Čarobnjak“ i ne crta editor. *W3.55 (`BA-settings-04`, [461](../backend/implementation/461-w355-ba-settings-04-install-owned-write-policy.md)):* to više nije samo UI metadata — `PUT /settings` i `PUT /settings/batch` odbijaju te ključeve sa **403 `SETTING_READ_ONLY`**, a pišu ih čarobnjak, rerun i checklist sa `source` zapisanim u change logu.
- [x] IN19: promjena paketa poništava odgodu koraka koje novi paket traži i UI objašnjava ponovno otvaranje.
- [x] IN21: ops-only rerun je iza `INSTALL_ALLOW_RERUN=true` + install tokena; ruta, CLI i runbook postoje, bez administratorskog UI-a.
- [x] IN22 (2026-10-18): TASKS i E2E README usklađeni su sa F6 implementacijom, specovima 51/52/53 i CI/SMTP ugovorom.
- [ ] IN13 (niska komponentna podstavka): širok frontend/backend inventar postoji, ali nema zasebnih `install-login-provider-step.spec.tsx` i `install-security-recommendations.spec.tsx`.
- [ ] IN14 (mjerenje): UI E2E **51 Minimum, 52 Standard i 53 Full** su napisani i ranije evidentirani kao zeleni. Lighthouse accessibility za stvarni `/install` (gate + Full korak + portal) i dalje nema sačuvan rezultat ≥ 95.
- [ ] IN20 (niska): inbound e-mail i LDAPS nemaju install-scoped „Testiraj konekciju“ akcije; postojeće domenske funkcije su iza sesijske prijave i rola.
- [ ] IN23: pozitivni 51/52/53 postoje; mali negativni browser paket za token/status/save/completion greške još nedostaje.
- [ ] IN24 (vlasnička odluka): CI podržava ručni `workflow_dispatch` sa `install_spec=51|52|53`, ali ne podiže vlastiti clean stack. Dispatch-only nasuprot izolovanom reset-stack poslu ostaje otvoreno; posao zato nije obavezna PR regresijska kapija.

---

## Faza 9 — Edge + quality (i dalje prva isporuka)

- [x] Edge Manifest V3: WS + throttled polling, redacted toasts, receipts/dedup
- [x] Quick reply chat (bez attachments) + Request Remote (Quick Assist) + audit
- [x] Frontend audit closeout (6.1 policy + modules 03, 01, 02; zatvoren 2026-10-14)
- [~] IN PROGRESS E2E kritični tokovi (RAW acceptance: create, routing/fallback, approvals, confidential, SLA, config; E2E specs 37/39 i cookie-enabled deployment su još otvoreni)
- [ ] RBAC test suite u CI

---

**Trenutni status:** Faza 9 — frontend audit closeout (plan 6.1 policy + modules 03, 01, 02) zatvoren 2026-10-14; aktivna je E2E kritična provjera. E2E cookie-enabled deployment/specs 37/39 i A2 browser QA nisu izvršeni/proglašeni prošlim. Nema commita; samo po izričitom zahtjevu vlasnika.
