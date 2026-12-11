# CI i e2e kapija — jeftinije bez gubitka pokrivenosti

> **Status: odobreno 2026-10-06 (odluke vlasnika, §4); implementirano istog dana.** Vlasnik je izabrao:
> (1) **PR prema `master` je kapija**, (2) **smoke podskup na PR-u + puni prolaz noću**, (3) **samo obavijest o
> neuspješnom deployu u Coolifyju** (bez prebacivanja deploya u CI).
>
> Ulaz: zatečeno stanje od 2026-10-06 — push na `master` pokreće tri joba, e2e traje 35–60 min i vrti se protiv
> **živog staging stacka**, a Coolify istovremeno rebuilda taj isti stack iz istog commita.

## 1. Zašto — šta je zatečeno (s dokazima)

| Zatečeno | Dokaz |
|---|---|
| Push na `master` pokreće backend (4 min), frontend (4 min) i e2e, koji čeka oba | `.github/workflows/ci.yml` (prije izmjene, `needs: [backend, frontend]`) |
| Puni e2e traje **35–62 min** i vrti se samo na `master`/`main` i ručno | runovi `37366461655` (61 min), `37356911706` (60 min), `37319859974` (62 min) |
| Novi push na isti ref **otkazuje** prethodni run | `concurrency.cancel-in-progress: true`; 4 od 12 zadnjih runova su `cancelled` poslije 0/1/4/14 min (`37366334426`, `37427924024`, `37420530104`, `37351082075`) |
| Dokumentacija pokreće isti puni e2e — `418ac44` dira **3 fajla, sva tri dokumentacija** (`DOCS_CHANGELOG.md`, `REVIEW_ANALIZA.md`, `docs/plans/modules/5.1-…md`) | `gh api repos/…/commits/418ac44 --jq '.files[].filename'`; run `37431588635` (isti commit, e2e `in_progress`) |
| e2e mjeri **staging stack**, ne ono što je CI upravo izgradio: Coolify gradi iz `master` čim push stigne | `e2e/README.md` („expects a live stack … Coolify contract"), `ops/COOLIFY.md` |

Zaključak: problem nije broj testova, nego to što je jedini automatizovani sloj vezan za događaj
(`push → master`) na kojem ne može biti kapija — u trenutku izvršavanja **već je deployovano**. Kapija mora
stajati prije `master`, a puni e2e tamo gdje stack miruje.

## 2. Novi model (implementirano u `.github/workflows/ci.yml`)

| Događaj | Šta se vrti | Trajanje (procjena iz mjerenja) |
|---|---|---|
| **PR prema `master`/`main`, dira kod** | `changes` → backend + frontend → **e2e smoke** (5 fajlova: 01, 02, 03, 15, 22); `retries=0`, `--max-failures=1` | ~4 + ~4 + ~10–15 min (najduži job drži kapiju) |
| **PR koji dira samo dokumentaciju** (`docs/**`, `.cursor/**`, `*.md`, `perf/results/**`) | `changes` → **`docs-guard`** (`check-docs-content` + njegov test, bez `npm ci`) | ~1 min |
| **push na `master`, dira kod** | `changes` → backend + frontend → **post-merge e2e** (mapirani specovi, §16); browser čeka da `/health` imenuje merge commit | ~10 min (gate) + 5–15 min (browser) |
| **push na `master`, samo dokumentacija** | ništa (workflow `paths-ignore`) | 0 min |
| **noćno (`schedule`, 01:00 UTC)** | backend + frontend + **puni e2e** (svih 36 fajlova, `retries=1`) | ~35–60 min, van radnog vremena |
| **ručno (`workflow_dispatch`)** | trijaža: `specs=10,18,22`, `retries: 0`, `max_failures: 8`, ili puni prolaz | minuti, ne desetine minuta |

### Zašto jedan `CI gate` job, a ne tri obavezna checka

Path filter na nivou workflowa i obavezni status check **ne idu zajedno**: kad je workflow preskočen, check se
nikad ne pojavi i PR ostaje „Expected — Waiting for status to be reported" — merge je blokiran trajno, bez
greške koja se vidi [1](https://github.com/orgs/community/discussions/44490). Zato filter radi **unutar** runa
(`changes` job), a obavezni check je jedan job `CI gate` koji:

- ima `if: always()` i `needs: [changes, backend, frontend, docs-guard, e2e]`,
- pada **samo** ako je neki job `failure` ili `cancelled`,
- u `$GITHUB_STEP_SUMMARY` ispisuje tabelu `job → result`, pa je u jednom pogledu vidljivo **šta je stvarno
  izvršeno**, a šta je preskočeno (nema „zelene kvačice bez testa" — preskočeno se eksplicitno vidi).

### Zašto `git diff`, a ne `dorny/paths-filter`

Repou se ne dodaje nijedna akcija trećeg lica; `changes` job koristi `git diff --name-only` protiv
`origin/<base>` (PR) ili `github.event.before` (push). Ako diff ne može da se izračuna (prvi push, force push,
plitka istorija), job se **fail-safe** ponaša: `code=true, docs=true` i vrti se sve. Provjereno simulacijom:

| Diff | `code` | `docs` | Ishod |
|---|---|---|---|
| samo `docs/d.md` | `false` | `true` | samo `docs-guard` |
| samo `src/a.ts` | `true` | `false` | backend + frontend + e2e smoke |
| `README.md` + `perf/results/r.md` | `false` | `true` | samo `docs-guard` |
| nepoznat base (`0000…`) | `true` | `true` | sve (fail-safe) |

### Datumi u ogledalu dokumentacije nisu kapija

`backend/content/docs/manifest.json` nosi `updatedAt` iz gita, pa datum zavisi od dubine klona i od trenutka
generisanja. Prvi push ovog rasporeda je upravo zato oborio `frontend` job (`REVIEW_ANALIZA.md`, CI-3), dok je
`docs-guard` s plitkim checkoutom prolazio. Provjera sinhronizacije sada poreda sve **osim** datuma, a razliku
ispisuje kao napomenu s imenima stranica (`node scripts/generate-docs-content.mjs` u punom klonu ih osvježi);
kapija tako ne zavisi od okruženja.

### Šta je namjerno ostavljeno kako je bilo

- **Preflight i tvrda e2e kapija** (`::error title=E2E did not run`) — ostaju; e2e se i dalje ne može „tiho
  preskočiti".
- **Sekvencijalni pristup staging stacku**: `e2e/playwright.config.ts` je `fullyParallel: false`, `workers: 1`,
  a specovi dijele iste podatke. Do 2026-11-27 je `concurrency` grupa bila samo po refu, pa su se **nightly
  (`master`) i PR run (`arena/…`) mogli izvršavati paralelno nad istim stackom**; §10 to zatvara job-level
  grupom `e2e-shared-stack`.
- **Perf smoke** ostaje nepromijenjen (samo `pull_request` + ručno).

## 3. Dokazi (izvršeno u ovom okruženju, 2026-10-06)

| Provjera | Komanda / način | Rezultat |
|---|---|---|
| YAML se parsira i ima očekivane okidače i jobove | `js-yaml` parse `.github/workflows/ci.yml` | okidači `push, pull_request, schedule, workflow_dispatch`; jobovi `changes, backend, frontend, docs-guard, e2e, gate` |
| Guard repoa za workflow YAML | `node scripts/check-workflows-yaml.mjs` | OK (dvotočke, dupli ključevi, tabovi) |
| Sintaksa svih `run` blokova | `bash -n` nad svakim `run` blokom (36 blokova) | 0 padova |
| Izbor moda e2e | simulacija `run` koraka za `pull_request` | `smoke subset (01,02,03,15,22)`, `retries=0`, `max-failures=1`, 5 fajlova |
| Izbor moda e2e | simulacija za `schedule` | bez `--max-failures`, `retries=1`, svi fajlovi |
| Klasifikacija izmjena | 4 scenarija u privremenom repou (tabela gore) | kako je opisano |
| Logika kapije | simulacija `gate` koraka kroz 5 ishoda | `skipped` prolazi; `failure` i `cancelled` padaju |

**Nije izvršeno ovdje:** sam GitHub run novog workflowa — prvi runovi su na grani vlasnika (PR) poslije mergea
ovih izmjena u `master`; dokaz je CI job `CI gate` i njegova tabela u summaryju.

## 4. Odluke vlasnika (2026-10-06)

| # | Pitanje | Odluka |
|---|---|---|
| 1 | Gdje je kapija za `master`? | **PR prema `master`** + obavezni status check (`CI gate`) |
| 2 | Koliko e2e na svakom mergu? | **Smoke podskup (~10–15 min)** na PR-u; **punih 71 test noću** i prije većeg mergea |
| 3 | Coolify? | **Samo obavijest o neuspješnom deployu**; auto-deploy ostaje, deploy se ne prebacuje u CI |

## 5. Šta vlasnik treba uraditi ručno (jednom)

Agentova GitHub integracija **nema** dozvolu za zaštitu grana (`gh api …/branches/master/protection` vraća
`403 Resource not accessible by integration`), pa ovaj korak radi vlasnik. Dovoljno je u GitHub UI-ju:
**Settings → Branches → Add branch protection rule** (`master`): ✅ *Require a pull request before merging*
(0 approvals), ✅ *Require status checks to pass* → dodati **`CI gate`**, ✅ *Require branches to be up to date*,
i **isključeno** *Include administrators* (da `git push origin master` iz ff-merge toka i dalje radi).

Isto kroz API — jedan red, JSON ide na stdin (radi i u Git Bash na Windowsu; `gh api … --input -` čita sa
standardnog ulaza, pa nema privremenog fajla ni problema s `/tmp` putanjom):

```bash
echo '{"required_status_checks":{"strict":true,"contexts":["CI gate"]},"enforce_admins":false,"required_pull_request_reviews":{"required_approving_review_count":0},"restrictions":null}' | gh api -X PUT repos/mudzy992/help-desk-enterprise/branches/master/protection --input -
```

Provjera da je zaštita zaista postavljena:

```bash
gh api repos/mudzy992/help-desk-enterprise/branches/master/protection --jq '{checks: .required_status_checks.contexts, strict: .required_status_checks.strict, admins: .enforce_admins.enabled, approvals: .required_pull_request_reviews.required_approving_review_count}'
```

Ako i vlasnik dobije `403`/`404`, njegov `gh` token nema pravo administracije repoa: `gh auth status`, pa
`gh auth refresh -h github.com -s repo` (klasičan token), odnosno fine-grained token s dozvolom
*Administration: read and write*. UI put (`Settings → Branches`) ne traži nikakav token i uvijek je rezerva.

> Napomena o `gh api` sintaksi: komanda prima **jedan** argument (putanju). Ako se u terminal zalijepi cijeli
> red iz bilješke — uključujući opis i strelicu — shell ga razbije na više riječi i `gh` javi
> `accepts 1 arg(s), received 8`; to nije greška u zaštiti nego u nalijepljenoj komandi.

> `enforce_admins: false` je namjerno: vlasnik i dalje smije direktno gurnuti `master` (npr. ff-merge u nuzdi),
> ali PR-ovi prolaze kroz kapiju. Ako se to ikad poželi zabraniti, postavi `true` — tada svaki put na `master`
> ide isključivo kroz PR.

**Coolify (obavijest):** *Notifications* → kanal (email/Discord/webhook) → uključi događaj **Deployment failed**
i pošalji testnu obavijest. Auto-deploy ostaje uključen. Opciono, i neoslonjeno na provjeru iz ovog repoa:
Coolify „Watch Paths" može preskočiti build za docs-only commit (ako se to uključi, neka lista bude ista kao
`paths-ignore` u `ci.yml`).

**Nakon prvog zelenog PR-a:** provjeriti da se u zaštiti pojavljuje tačno ime checka **`CI gate`** (ime joba);
ako je dodano prije prvog runa, GitHub traži da se check pojavi barem jednom prije nego se može izabrati.

## 6. Kako se koristi u trijaži

1. Crven PR → u runu otvoriti **Summary** tabele `CI gate` (šta je palo), pa log e2e koraka.
2. Ponoviti samo problematične specove: **Actions → CI → Run workflow** (`specs=10,18,22`, `retries: 0`,
   `max_failures: 8`).
3. Puni prolaz prije većeg mergea: **Run workflow** bez `specs`; noćni prolaz teče sam.
4. Ako je PR samo dokumentacija, ne očekivati e2e — tabela pokazuje `skipped` za backend/frontend/e2e, a zelen
   je `Docs guard`.

## 7. Veze

- `e2e/README.md` — šta e2e job traži (varijable, secreti, preflight) i novi raspored po događajima.
- `ops/COOLIFY.md` — Coolify strana (deploy, healthcheck); obavijest o neuspješnom deployu je opisana ovdje, §5.
- `.cursor/plans/quality-e2e-critical-flows/HANDOFF.md` — izvorni dogovor („CI unit gate zasebno; E2E job na
  `workflow_dispatch` / `main`") je ovim dokumentom zamijenjen.
- `REVIEW_ANALIZA.md` — e2e kapija iz vala 5 (E-1) ostaje na snazi; ovaj dokument je ne mijenja, samo je
  pomjera na PR i dodaje noćni puni prolaz.

## 8. Kad stack nestane tokom noćnog runa (2026-11-17)

Noćni run [`44049572740`](https://github.com/mudzy992/help-desk-enterprise/actions/runs/44049572740)
(`schedule`, `master` @ `2c7b12c`) pao je sa **18 crvenih testova**. Zeleni su bili build/unit, PostgreSQL+Redis
integracija, container i supply chain, frontend i Docs guard; pali su `E2E critical flows` i `CI gate`.
Playwright: 109 prošlo, 18 palo, 0 flaky, 1 preskočen, 47 minuta.

**Uzrok nije kod.** Preflight je u 08:46 UTC dobio `200` na `/health`, a onda je u toku runa reverse proxy
počeo da vraća **svoju HTML stranicu** (`<title>Site not available</title>`, HTTP 503, `meta robots noindex`,
`--accent #6b16ed`) i za API i za aplikaciju. Dokazi iz sačuvanog Playwright izvještaja:

- 13 padova = `ApiRequestError: HTTP_503: <!DOCTYPE html>` (specovi 42 ×4, 43, 44 ×3, 45, 46 ×2, 47 ×2) — svaki
  je ponovljen jedanput (`retries=1`) i opet dobio proxy stranicu;
- `43-privacy-notice-editor:129` — aplikacija je umjesto forme za prijavu prikazala ekran
  „Status instalacije nije moguće provjeriti / Server nije odgovorio…“ (gate na `GET /install/status`), a helper je
  to vidio kao 20 s timeout na `locator.fill`;
- `48-captcha-turnstile:66` — `SyntaxError: Unexpected token '<'` (JSON parse nad proxy stranicom);
- `49-docs-smoke:6` i `42:686` — timeout u istom prozoru.

Proxy se do kraja runa nije vratio. Zašto je aplikacija stajala (restart, OOM, deploy) iz runnera se **ne može**
utvrditi — to je zapis hosting sloja (Coolify) za taj interval. Zato je implementacija okrenuta ka tome da takav
događaj bude **prepoznat, kratko prekinut i tačno imenovan**, a ne da se čita kao 18 regresija:

| Mehanizam | Gdje | Efekat |
|---|---|---|
| Preflight čeka do 120 s | `.github/workflows/ci.yml` | restart/rolling redeploy prije runa ne obara job; provjerava `200` **i** `{"status":"ok"}`, pa i `$E2E_BASE_URL/` |
| Gateway retry u klijentu | `e2e/helpers/api-client.ts` | `502/503/504` sa tijelom koje nije naš JSON = proxy, pa se ponavlja (2 s / 10 s / 20 s) i za write; na kraju `STACK_UNAVAILABLE` |
| Watchdog | `e2e/scripts/run-e2e.mjs` | `/health` svakih 15 s; 4 uzastopna neuspjeha (~45 s) prekidaju Playwright uz jednu `::error` anotaciju i `stack-watch.json` |
| Klasifikacija | `e2e/scripts/summarize-playwright-json.mjs` | `[stack]` / `[stack-suspect]` oznake; trijažni red (`specs=…`) samo za prave padove |
| Vremenska linija | `stack-watch.json` (+ artifact) | tačan prozor `firstAt`–`lastAt` i da li se stack vratio — uporedivo sa Coolify historijom |

Jedini pravi (ne-infrastrukturni) pad u tom runu bio je **spec 30**: tvrdnja da je broj problema vidljiv na
stranici tiketa, bez otvaranja sekcije koja ga drži. `DetailSection` drži `problems`, `links` i `formData`
**sklopljene** (`frontend/src/lib/tickets/detail-sections.ts`), pa se link razriješio kao `<a>` koji je `hidden`.
Popravka: helper `openDetailSection(panel)` (`e2e/helpers/ticket-detail-sections.ts`) + provjera unutar panela.

Operativno: crven e2e job sa `STACK OUTAGE` blokom **ne** znači popravku koda. Provjeri da
`$E2E_API_URL/health` vraća `200` + `{"status":"ok"}`, pogledaj Coolify historiju za navedeni prozor, pa pusti
`specs=<brojevi iz sažetka>` (bez `[stack]` oznake).

## 9. Noćni run 45139438329 (2026-11-23): `06-confidential` — pretpostavka o rutiranju, ne procurena tajna

Noćni run [`45139438329`](https://github.com/mudzy992/help-desk-enterprise/actions/runs/45139438329)
(`schedule`, `master` @ `3d4ed11`) pao je na `E2E critical flows`/`CI gate`. Playwright: **125 prošlo, 1 palo,
1 flaky, 1 preskočen** (42 min). Jedini pravi pad:

```
FAIL 06-confidential.spec.ts:15 — agent without ACL is denied; SuperAdmin can open it
     Error: expect(received).rejects.toThrow() — Received promise resolved instead of rejected
```

**Uzrok nije procurena tajna.** Tiket je bio klasifikovan `INTERNAL` sa `isConfidential: true`, ali je dobio
`assignedGroupId` (grupa „Unrouted"), a E2E agent je član te grupe. `evaluate-confidential-ticket-access.ts`
tada vraća `allowed: true, via: 'handler_group'` — **član handlerske grupe je dokumentovan kanal pristupa**, uz
primaoca, učesnike, grantove, dozvoljene role/grupe i break-glass. Test je bio napisan na pretpostavci:

> „Svježa usluga nema routing pravilo, pa tiket ostaje `UNROUTED` i agent nema handlersku grupu."
> (`06-confidential.spec.ts`, komentar iznad testa)

Ta pretpostavka je o stack-podacima, ne o kodu: `resolveTicketRouting` traži pravilo **po tačnom `serviceId`**, pa
svježa usluga zaista nema pravilo — ali tiket onda ide u **unrouted queue**, a taj red ima
`private.ticket.unroutedQueue.targetGroupId` (na ovom stacku grupa „Unrouted"). Tiket je time dodijeljen grupi u
kojoj agent radi i pristup je legitimno otvoren. Ista stvar je već bila poznata u specu 02 („a live stack may have
a wildcard rule…"), ali u specu 06 nije bila pokrivena.

**Popravka (`06-confidential.spec.ts`).** Premisa se sada **gradi i dokazuje**, a ne pretpostavlja:

| Korak | Šta dokazuje |
|---|---|
| `POST /groups` → `E2E Confidential <stamp>` **bez članova** | handlerska grupa kojoj nijedan E2E akter ne pripada |
| `POST /routing/rules` za svježu uslugu → ta grupa | tiket ide `exact` rutom, ne u fallback red |
| `GET /tickets/:id` kao **primalac** (`isConfidential === true`, `assignedGroupId === grupa`) | premisa je stvarna prije nego što se tvrdi odbijanje |
| `GET /tickets/:id` kao agent → `rejects` | odbijanje je posljedica politike, ne slučajnosti stacka |
| `finally`: brisanje pravila i grupe (best effort) | nema nakupljanja E2E grupa; `ops/sql/cleanup-e2e-data.sql` čisti ostatke |

Faktovi se čitaju kao **primalac**, jer SuperAdmin prije break-glasa može legitimno imati *manje* prava od njega.

**Dokaz.** Ciljani trijažni run
[`45148046860`](https://github.com/mudzy992/help-desk-enterprise/actions/runs/45148046860)
(`workflow_dispatch`, `specs=06`, `retries=0`, `max_failures=8`) — **zelen**: `1 passed, 0 failed, 0 flaky,
0 skipped` (27 s), `CI gate` ✓. Push-CI istog commita `45148040366` ✓.

**Šta ovo govori o noći, a šta ne.** Prozor ispada stacka 08:48–09:22 UTC objašnjava *flaky* `09-config-ops`
(`CONFIG_CATALOG_STATE_CONFLICT` zbog istovremenih E2E izmjena kataloga), ali **ne** pad speca 06, koji se desio u
08:40, prije prozora. Prethodne dvije noći: 2026-11-22 (`44999494543`) crvena je bila zbog **greške u reporteru**
(`$E2E_API_URL` pod `set -u`), što je već popravljeno u `e2e/scripts/report-stack-outage.mjs`; 2026-11-21
(`44882525653`) pao je spec 31 (`CHANGE_CAB_GROUP_REQUIRED`), koji je od tada prošao.

**Operativna posljedica za konfiguraciju.** Confidencijalni tiket koji nema routing pravilo pada u unrouted red i
time postaje vidljiv **cijeloj ciljnoj grupi tog reda** — to je namjerno (ta grupa ga obrađuje), ali znači da
`private.ticket.unroutedQueue.targetGroupId` treba birati kao grupu koja smije vidjeti i povjerljive tikete.

## 10. Noćni run 45973287907 (2026-11-27): TOTP replay i mrtav socket, ne dvije regresije

Noćni run [`45973287907`](https://github.com/mudzy992/help-desk-enterprise/actions/runs/45973287907)
(`schedule`, `master` @ `20de2627`) pao je na `E2E critical flows` i `CI gate`; svi ostali poslovi (build/unit,
PostgreSQL + Redis integracija, container + supply chain, frontend, Docs guard) bili su zeleni.
Playwright: **125 prošlo, 2 pala, 4 flaky, 2 preskočena**, 55 minuta. Padovi (oba poslije `retries=1`, dakle
dvaput):

| Test | Poruka | Šta je stvarno bilo |
|---|---|---|
| `37-authentication-security.spec.ts:33` | `ApiRequestError: MFA_INVALID_CODE` na `POST /auth/mfa/recovery-codes` | server-side replay guard je odbio TOTP korak koji je **drugi run** već potrošio |
| `59-notifications-realtime.spec.ts:9` | `expect.poll` na `notification.created` frame, 30 s timeout | socket je umro sa restartom stacka; frame nije mogao stići |

**Zašto `37` nije regresija.** TOTP korak je single-use i to se pamti **na računu**, a svaki E2E job drži svoj
`lastStep` u `e2e/.auth/mfa.json`. Noćni run je krenuo u 09:23 UTC; u 09:40 su istovremeno radili PR run i push
run iste grane nad istim dijeljenim stackom. Dva nezavisna brojača koraka, jedan server-side brojač — drugi
potrošač istog 30 s koraka dobija `MFA_INVALID_CODE`. To je replay zaštita koja radi, ne pokvaren login.

**Zašto `59` nije regresija.** Watchdog je u istom runu zabilježio 8 epizoda neuspjelog `/health` između
09:44:02 i 10:20:33 UTC (37 min, stack se vratio prije kraja joba). Socket test drži otvoren panel i traži
frame za konkretan `messageId`; ako transport padne poslije `POST /tickets/:id/messages`, frame je izgubljen i
nijedan retry ga ne može vratiti. Test to do sada nije razlikovao od „notifikacija nije poslana".

**Popravke (paket `27f49610`).**

| Popravka | Gdje | Efekat |
|---|---|---|
| Retry na replay, ne na grešku | `e2e/helpers/mfa.ts` (`withFreshTotpCode`, `isTotpReplayError`) + `e2e/helpers/api-client.ts` (`requestJsonWithTotp`, `requestWithTotp`) | `MFA_INVALID_CODE` ⇒ potroši **sljedeći** korak jednom; svaka druga greška se baca odmah. Svi API call siteovi (20, 37, 39, 46, 47) idu kroz helper |
| Živ socket prije upisa i poslije njega | `e2e/tests/59-notifications-realtime.spec.ts` | provjera `readySockets` neposredno prije `POST`; ako transport padne u toku isporuke, pad nosi `STACK_UNAVAILABLE` i klasifikuje se kao `[stack]`, a ne kao tihi `false` |
| Jedan browser run nad stackom | `.github/workflows/ci.yml` (`e2e`, `e2e-install-wizard`) | job-level `concurrency.group: e2e-shared-stack`, `cancel-in-progress: false` — nightly se **ne** otkazuje, nego čeka; PR run ne može trošiti iste račune paralelno |
| Guard nad guardom | `scripts/check-workflows-yaml.test.mjs`, `e2e/unit/mfa-fresh-code.spec.ts` | brisanje concurrency grupe ili retry semantike ruši test bez stacka |

**Dokaz.** Trijažni dispatch `45993969969` (`specs=37,59`, `retries=0`, `max_failures=8`, `skip_gates=true`) nad
istim stackom: **10 prošlo, 0 palo, 0 flaky, 0 preskočeno** — oba testa iz noćnog pada, bez ijednog retryja.
Push run `45993970452` (isti commit) zelen.

**Šta ovo ne tvrdi.** Popravka ne dokazuje da je notifikacija uvijek isporučena — dokazuje da mrtav transport
više ne izgleda kao tiha regresija i da mjerenje više ne zavisi od toga koji je run prvi potrošio TOTP korak.
Reprodukcija je namjerno ostala na trijažnom dispatchingu (`specs=37,59`, `retries=0`) nad istim stackom.

## 11. Dupli runovi, mapiranje specova i tihi e-mail (2026-11-27)

**Povod.** PR #52 (`W2.34`) je imao dva runa: `46061230132` na code commitu i `46064203121` na docs commitu
(`EXECUTION-PLAN-REMAINING.md` + jedan closeout). Drugi je ponovio **cijeli** matriks — backend 6m47s, integracija
22m26s, frontend 3m35s, container 2m57s, E2E 10m26s — jer `changes` radi `git diff --name-only origin/master HEAD`,
tj. gleda **cijeli PR**, a ne zadnji commit. U prozoru `W2.29`–`W2.34` bilo je 12 PR E2E runova; četiri su bila
docs-only commitovi na već zelenom PR-u. Nijedan od tih runova nije uhvatio regresiju, a specovi `01/02/03` prave
tikete kroz UI, pa stack pri tome **stvarno** šalje notifikacioni e-mail — svaki run i svaki rerun troše dnevnu kvotu
provajdera.

**Šta je promijenjeno.**

| Tačka | Prije | Sada | Dokaz |
|---|---|---|---|
| Obim posla za PR | diff `origin/base..HEAD` (cijeli PR) | `scripts/ci-change-scope.mjs`: posao se preskače **samo** kad je sve od zadnjeg **zelenog** PR runa dokumentacija; inače sve ide | 9 testova u `scripts/ci-change-scope.test.mjs` |
| E2E skup na PR-u | fiksno `01,02,03,15,22,54` | `scripts/e2e-spec-selection.mjs`: putanja → spec; fallback na šest za **nepoznato** i kad unija pređe 4 fajla. Od `W2.56a` mapa pokriva **41** spec broj i **30** modula, sa censusom koji pada ako modul sa rutama nema ni pravilo ni izuzetak (§17) | 19 testova u `scripts/e2e-spec-selection.test.mjs` (uključujući census ⇄ `backend-wiring-manifest.json`) |
| Preklapanje runova | workflow `concurrency` sa `cancel-in-progress` samo na PR | **nepromijenjeno** — `group: ci-${{ github.workflow }}-${{ github.ref }}`, `cancel-in-progress` na PR; master run se ne otkazuje jer je zapis | `.github/workflows/ci.yml` (postavljeno 2026-10-06) |
| E-mail u PR smoke runu | `E2E_ALLOW_EMAIL_SEND` čuva samo eksplicitni send u specu 18; `01/02/03` šalju mimo njega | `E2E_DISABLE_EMAIL_CHANNEL=1` na PR-u: suite zatvori kanal kroz settings API i vrati ga u teardownu; noćni run ga ostavlja otvorenog | `e2e/helpers/outbound-email-gate.ts` + 9 unit testova |

**Zašto ovo ne slabi kapiju.**

- `CI gate` ostaje jedini obavezni status check i ostaje `always()`; tabela u summary-ju sada ispisuje i
  `Scope: <scope> - <razlog>` i `E2E specs: <lista> (<razlog>)`, pa se preskočeno vidi, a ne pretpostavlja.
- Preskakanje je dozvoljeno **samo** kad je zadnji zeleni run te grane prošao cijeli workflow, a sve između je
  dokumentacija. Nema zelenog runa, nema API dozvole, ili nepoznat diff ⇒ sve se vrti (fail-safe).
- Mapiranje nikad ne smanjuje skup ispod onoga što može uhvatiti promjenu: nepoznata putanja, `common/**`,
  `app.module.ts`, `prisma/**`, `.github/**` i svaka unija veća od četiri fajla vraćaju **punih šest**.
- E-mail kanal se ne mockuje: in-app notifikacije, šabloni, delivery redovi i health panel rade dalje i bilježe
  `email_channel_disabled`; noćni run i dalje pokriva stvarno slanje.

**Kako se vidi u runu.** Odluka gejta se upisuje u `e2e/test-results/outbound-email-gate.json`
(`{requested, channelBefore, channelClosed, restoredTo}`), a taj direktorij ide u `playwright-report` artifact.
Iznad toga, korak **„Report the outbound e-mail gate"** (`if: always()`) čita taj fajl i ispisuje ga kao
`::notice` check-run annotaciju — pa je iz samog runa (bez loga i bez artefakta) vidljivo je li kanal za PR
zatvoren i je li poslije vraćen; ako fajl ne postoji, annotacija to kaže eksplicitno umjesto da prećuti.

**Šta ovo ne tvrdi.** Mapiranje ne dokazuje da je odabrani spec dovoljan za svaku izmjenu, a fallback **nije**
garancija pokrivenosti: šestorka pokriva tickets/routing/groups/OU/dashboard/a11y, ne „bilo koji modul". Za
`security` i `sla` fallback ne dira modul uopšte — izmjereno i ispravljeno u `W2.56a` (§17).

**Ishod prvog dana (2026-11-27/28).**

| Run | Commit | Rezultat | Šta je pokazao |
|---|---|---|---|
| `46080648126` (push) | `03700531` | ✗ | `Frontend build + test` je pao na koraku koji testira sam workflow-YAML guard: test je tražio stari bash `case` literal iz `ci.yml`, a klasifikacija se preselila u `scripts/ci-change-scope.mjs`. Guard sada provjerava `classifyPath()` iz modula (16/16). Run je pošteno pao — nije bio zelen. |
| `46081404211` (PR) | `5705fa96` | ✓ | Prvi puni PR run: backend, integracija, frontend, container, docs i E2E zeleni; `E2E critical flows` 9m53s, integracija 14m39s. |
| `46083269566` (PR) | `1f143355` | ✓ | Gate uz `playwright-report` artifact; annotacija otkrila da log i artifacti žive na hostu koji sandbox ne dohvata, pa je dokaz morao ići kroz `api.github.com`. |
| `46085283825` (PR) | `b7b1c57d` | ✗ | `break-glass-command.integration.spec.ts` — `IdempotencyError(inProgress)` u `request-idempotency.service.ts:125`; ista putanja je prošla u runovima prije i poslije, a ovaj PR ne dira backend. Flake pod paralelnim opterećenjem, ne regresija. |
| `46086785277` (PR) | `4cf83612` | ✓ | Cijeli matriks zelen; E2E annotacija `Outbound e-mail gate` nosi `{requested, channelBefore, channelClosed, restoredTo}` iz note fajla — `channelClosed:false` + postavljen `restoredTo` znači da je kanal za vrijeme runa bio zatvoren i da je vraćen. |

Naučeno: guard koji čita workflow kao **tekst** puca svaki put kad se logika preseli u modul — zato sada čita
ponašanje (`classifyPath`), a ne literal. Isto važi za dokaz: ono što se ne vidi iz runa (log, artifact) mora
završiti u kanalu koji run sam nosi (check-run annotacija).

## 12. Noćni run 46390067905 (2026-11-30): jedan ispad stacka i dvije ugovorne greške u E2E sloju

Noćni run [`46390067905`](https://github.com/mudzy992/help-desk-enterprise/actions/runs/46390067905)
(`schedule`, `master` @ `bdb10d33`) pao je na `E2E critical flows` i na `CI gate`; svi ostali poslovi bili su
zeleni (build/unit, PostgreSQL + Redis integracija 22m49s, container, frontend, Docs guard). Playwright:
**43 min, prekinut watchdog-om**. Četiri različita uzroka, nijedan nije „E2E je generalno nestabilan":

| Test | Poruka | Šta je stvarno bilo |
|---|---|---|
| `04-realtime-notifications` | `expect.poll` na `EMAIL`/`EDGE_EVENT` job, 30 s | pao **unutar** prozora ispada stacka (10:18–10:40 UTC): worker/queue nije odgovarao. Infrastruktura. |
| `55-session-refresh-draft` | `Target page, context or browser has been closed` | watchdog je ugasio Playwright — posljedica ispada, ne test. |
| `09-config-ops` | `409 CONFIG_CATALOG_STATE_CONFLICT` (`CATALOG_ENTITY_SET_CHANGED`) na rollback | **ugovorna greška testa**: snapshot je držan preko browser prijave, UI aktivacije i 20 s poll-a, a drugi spec u istom trenutku mijenja katalog. Hronično — isti pad u runovima `46241758806`, `46126787346`, `45973287907`. |
| `10-forward-cross-ou` | `400 INVALID_DISTINGUISHED_NAME` na `POST /organizational-units` | **ugovorna greška testa**: DN je čitan iz `GET /organizational-units/tree`, a ta ruta je od W2.36 **sužena po dozvoli** — bez `organizationalUnit.manage` vraća summary projekciju (`id`, `name`, `type`, `parentId`) bez `distinguishedName`. Tijelo je zato nosilo `OU=E2EForwardOU,undefined`. |

`38-users-groups-rbac` iz runa `46241758806` (2026-11-29) nije u ovom spisku jer je popravljen prije njega: W2.41
je premjestio `reason` u `details` i spec ga sada čita kroz `readErrorDetail` (run `46390067905` ga je prošao).

**Popravke.**

| Fajl | Šta sada važi |
|---|---|
| `e2e/helpers/distinguished-name.ts` (nov) | `childDistinguishedName(parentDn, value)` escape-a RDN po RFC 4514 i **odbija** parent koji nije DN — sa vrijednošću u poruci. Pokriveno offline testom `e2e/unit/distinguished-name.spec.ts` (**4**, bez stacka). |
| `e2e/tests/10-forward-cross-ou.spec.ts` | parent DN se čita sa **detalja** `GET /organizational-units/:id` (isti ugovor koji koristi spec 63), a ne sa stabla; `UnitNode` više ne tvrdi da stablo nosi DN; neuspjeh kreiranja imenuje DN koji je odbijen. |
| `e2e/tests/09-config-ops.spec.ts` | `CONFIG_CATALOG_STATE_CONFLICT` / `CATALOG_ENTITY_SET_CHANGED` se **ponavlja** sa svježim snapshotom (do 3 pokušaja), jer je to odgovor koji API sam nudi. Svaki drugi kod se baca na prvom pokušaju — retry ne može sakriti regresiju. |

**Dokaz.** Dvije popravke se ne mogu izvršiti u sandboxu (nema stacka). Izvršene su ciljanim trijažnim
dispatch-om [`46412916807`](https://github.com/mudzy992/help-desk-enterprise/actions/runs/46412916807)
(`workflow_dispatch`, grana `arena/864951a6-help-desk-enterprise` @ `1774b3f9`, `specs=09,10`, `retries=0`):
`E2E critical flows` **✓ 2m6s**, `Playwright (results.json): 2 passed, 0 failed, 0 flaky, 0 skipped` — oba
speca su pala u noći `46390067905` i oba su prošla poslije popravke, na istom stacku. Uz to: typecheck
(`npx tsc --noEmit -p tsconfig.json`), offline suite helpera **25/25**, script testovi **38/38**, `Docs guard`.

**Šta ovo ne tvrdi.** Popravke ne dokazuju da su te dvije klase greške iscrpljene: helper sada *odbija* DN koji
nije DN i imenuje vrijednost, pa bi sljedeći takav pad u noći bio odmah čitljiv, ali ista zamka („projekcija
sužena po dozvoli") postoji na svakoj ruti koja ima dva oblika odgovora. Ispad stacka se ne „popravlja" kodom — watchdog i trijažna klasifikacija su
radili tačno ono za šta postoje: run je crven, a razlog je imenovan u check-run sažetku pre nego što je iko
otvorio log.

## 13. PR #80 (2026-12-30): prvi zeleni `E2E critical flows` uz izmjenu capability ugovora

Do sada su E2E poslovi padali zbog **ugovornih grešaka testa** (§12), pa je vrijedno zabilježiti run u kojem
se frontend mijenjao namjerno, a E2E je prošao bez ijednog retryja: PR
[`#80`](https://github.com/mudzy992/help-desk-enterprise/pull/80) (`arena/864951a6-help-desk-enterprise`
@ `a64fa375`, W2.54) dira `useSessionCapabilities`, `admin-access`, `route-access`, config-version
predikate i parser sesije — dakle tačno sloj koji E2E koristi za prijavu i navigaciju.

| Posao | Rezultat |
|---|---|
| Backend build + test | ✓ 7m6s |
| Backend PostgreSQL + Redis integration | ✓ 23m34s |
| Backend container + supply chain | ✓ 4m21s |
| Frontend build + test | ✓ 2m42s |
| Docs guard | ✓ 11s |
| **E2E critical flows** | **✓ 11m28s** — `Playwright (results.json): 28 passed, 0 failed, 0 flaky, 0 skipped` |
| k6 smoke ([`46420634589`](https://github.com/mudzy992/help-desk-enterprise/actions/runs/46420634589)) | ✓ 8m45s |
| `E2E install wizard`, inventory | `skipping` (workflow sam preskače po scopeu izmjene) |

**Šta ovo ne tvrdi.** E2E set ne poznaje scoped capability matricu — specovi se prijavljuju kao
instalacijski administrator, čija je `globalPermissionKeys` lista puna i prije i poslije izmjene. Zeleni run
zato tvrdi „nema regresije u postojećim tokovima", a ne „scoped grant se ponaša tačno tako kroz browser";
to drugo tvrdi ugovorni test u backendu
([`393`](../backend/implementation/393-w254-ba-authorization-05-session-scope-grants.md)), koji pita
**stvarni** `evaluateAuthorizationAccess`, a ne HTTP.

## 14. PR #81 (2026-12-31): kapija je uhvatila test koji dokazuje politiku koja ne postoji

Ovaj paket (`W2.55`) uveo je pravilo da evaluator odbija **svaki** token kojeg katalog ne poznaje. Prvi
CI prolaz je zato pao na integraciji — i to je bio tačan ishod: `evaluate-resource-policy.integration.spec.ts`
je za matricu scopeova kreirao **izmšljenu** permisiju (`it.resource.read.<stamp>`) i nad njom očekivao
`allowed: true`. Test je dokazivao odluku za ključ koji nijedna ruta ne može imenovati.

Zašto ga lokalno nije bilo: integracioni suiteovi traže PostgreSQL (`PRIVACY_IT_DATABASE_URL`) i u ovom
okruženju se ne izvršavaju, pa je jedina lokalna provjera bila `nest build` i unit sloj — a tip tu ne pomaže,
jer je izmšljena permisija bila **red u bazi**, ne literal u kodu. Kapija je pokrila upravo ono što lokalna
provjera po definiciji ne može.

**Popravka.** Fixture koristi stvarni `permissionKeys.assetRead` (upsert; red se brije samo ako ga je test
napravio). Poslije toga integracija prolazi (**15m53s**), uz `Backend build + test` **5m8s**, container
**3m54s**, frontend **4m43s**, Docs guard **8s** i k6 **8m31s**.

**Odvojen šum, isti run.** `E2E critical flows` je pao **prije** integracije (`01-ticket-create`, 90 s
timeout na klik u katalogu), ali sa drugačijim dokazom: stranica je prikazivala „Status instalacije nije
moguće provjeriti — server nije odgovorio", tj. `GET /install/status` nije odgovorio prije nego se katalog
renderovao. Ta ruta **nema** permission zahtjev, a pun `AppModule` se kompajlira u `app.module.spec.ts`
(2/2 — dakle nijedan dekorator nije bacio pri podizanju). Trijažni dispatch `specs=01`, `retries=0` je isti
spec prošao **1/1 za 30,8 s** — ali v. §15: taj run nije vidio kod iz PR-a, nego deployovani `master`.

**Šta ovo ne tvrdi.** Kapija nije „uhvatila regresiju u aplikaciji" — uhvatila je **test čiji fixture više ne
opisuje proizvod**. To je vrijedno isto koliko i regresija: zelena integracija nad izmšljenim tokenom tvrdila
bi da scope pravila rade za politiku koju niko ne može napisati. E2E dio ovog runa **ne** dokazuje ništa o
kapiji osim da watchdog i trijažna klasifikacija rade: pad je bio stack, ne kod.

## 15. Šta `E2E critical flows` na PR-u zaista dokazuje — i šta ne

Ovo je najčešća zabuna, pa stoji eksplicitno: **e2e job ne gradi aplikaciju.** `actions/checkout` uzme
`e2e/` (**specove i helpere**) iz brancha, ali Playwright ide na `vars.E2E_BASE_URL` i `vars.E2E_API_URL`,
dakle na revision koji je Coolify zadnje podigao iz `master`-a. Secreti daju samo aktere i (opciono) SSH tunel
do baze; nema koraka koji builduje backend/frontend, diže kontejnere ili deployuje branch.

| Job | Čiji kod mjeri | Gdje se izvršava |
| --- | --- | --- |
| `Backend build + test` | **PR-ov** | runner, ts-jest, bez baze |
| `Backend PostgreSQL + Redis integration` | **PR-ov** | runner + efemerni `postgres:17` / `redis:7` servisi |
| `Frontend build + test` | **PR-ov** | runner, jsdom |
| `Backend container + supply chain` | **PR-ov** | image se gradi iz checkout-a |
| `k6 smoke` | **PR-ov** | lokalni build, `BASE_URL: http://127.0.0.1:10001` |
| `E2E critical flows` | **deployovani** (`master`) | `vars.E2E_API_URL` / `vars.E2E_BASE_URL` |

Posljedice koje treba znati prije nego se pozove na zelen e2e:

- **Zelen PR e2e ne znači „diff radi".** Znači „stack je zdrav i deployovani `master` prolazi smoke podskup".
- **Crven PR e2e ne znači „diff je pokvaren".** Najčešće je stack (pad, restart, proxy) ili već pokvaren
  `master` — i **može blokirati nepovezan PR**, što je i korisno: vidi se da kapija mjeri okruženje, ne diff.
- **Regresija u diffu se kod e2e sloja otkriva poslije mergea** — od 2026-12-01 odmah poslije njega, ne tek
  noću: push na `master` pokreće mapirane specove čim `/health` potvrdi da je merge živ (§16). Kapija za sam
  diff i dalje su unit + integracija + frontend + container + k6; post-merge gate je prvi prolaz nad
  deployovanim kodom.
- **PR koji dira `e2e/**` vrti nove specove protiv stare aplikacije** — moguć je lažni crveni (spec traži novi
  UI) i lažni zeleni (stari UI još prolazi). Takav PR se ne ocjenjuje po e2e ishodu samom; traži se dispatch
  poslije deploya.
- **Za izmjene koje padaju pri podizanju** (npr. W2.55: nepoznat policy token) e2e bi bio prvi znak — ali
  tek noću. Zamjena je `backend/src/app.module.spec.ts`, koji kompajlira cijeli `AppModule` i time prođe kroz
  svaki dekorator prije nego što bilo šta ode na stack.

Ovo nije propust koji se ovim tekstom „priznaje" — to je odluka iz §2 (kapija mora stajati **prije** `master`-a,
a Coolify u trenutku `push`-a na `master` već rebuilda stack). Ali onda kapija mora biti opisana onako kako
radi: PR e2e je **kanarinac okruženja**, a ne dokaz o diffu.

## 16. Post-merge gate: browser se pokreće sam, ali tek kada je merge zaista živ

**Problem koji rješava.** Do sada je push na `master` bio jedini događaj na kojem e2e *ne* može biti kapija —
Coolify u tom trenutku rebuilda isti stack, pa bi run opisivao kontejner koji upravo nestaje. Zato je
regresija u diffu kod browser sloja bila otkrivena tek noću, poslije mergea: e2e je bio detektor, ne kapija.

**Rješenje.** Push na `master` pokreće **post-merge gate** (`ci.yml`, job `e2e`, novi `push` režim):

1. `changes` izračuna diff mergea (`BEFORE_SHA..HEAD`) i mapira ga na specove (`scripts/e2e-spec-selection.mjs`,
   isto pravilo kao na PR-u — fallback na smoke set samo kada putanja nije mapirana ili je presiroka).
2. `node scripts/wait-for-deployed-revision.mjs` pita `GET /health` dok ne dobije **merge commit**, i to
   *prije* Preflighta: tokom rebuilda stack često nije dostupan, a Preflight odustaje nakon 120 s.
3. Tek tada se vrte mapirani specovi (`retries=1`, bez `max_failures` — gate ne staje na prvom padu).

**Kako se dokazuje da je deploy stigao.** `/health` od 2026-12-01 vraća `commit` (`SOURCE_COMMIT`, fallback
`APP_VERSION`) i `startedAt` (vrijeme starta procesa). Redoslijed odlučivanja:

| Stanje | Odluka |
| --- | --- |
| `commit` se poklapa (prvih 7 znakova, bilo koja strana) | deploy potvrđen |
| `commit` je različit | čekaj — stari kontejner još odgovara |
| `commit` nema, `startedAt` je poslije mergea (uz 60 s tolerancije na skew) | deploy potvrđen (host ne šalje commit) |
| `commit` nema, `startedAt` je prije mergea | čekaj — to je prethodni kontejner |
| nema ni jedno | **pad** — gate ne može razlikovati merge od prethodnog kontejnera i odbija da mjeri |

**Rok.** `vars.E2E_DEPLOY_WAIT_SECONDS` (default **420 s**, tj. 7 min — pokriva zatečenih 30 s–3 min sa
rezervom). Istek roka je **pad**, ne upozorenje: ako merge nije živ poslije sedam minuta, deploy je pao ili
je Coolify izgradio drugu reviziju, a zeleni browser bi to sakrio.

**Zašto „nema metapodataka" nije upozorenje.** Prvi stvarni prolaz (2026-12-01, merge #83) je pokazao cijenu
popustljive varijante: `/health` tada nije imao ni `commit` ni `startedAt` — ta polja su bila **u istom mergeu
koji se deployovao** — pa je gate, po tadašnjem pravilu, poslije 60 s zdravih odgovora pustio browser. Rebuild
je zatim oborio stack nasred runa: `/health` nije odgovarao **8 minuta** (19:17–19:24 UTC), `15-workflow-unrouted-realtime`
je pao na `NETWORK PUT /settings/batch failed`, a watchdog je run označio kao **`STACK OUTAGE`**. Zato je
pravilo sada fail-closed: stari kontejner koji odgovara 200 **nije** dokaz deploya, a gate bez metapodataka
od reflektora odbija da mjeri i imenuje `SOURCE_COMMIT` kao popravku.

**Šta gate ne rješava.** Ako je stack nedostupan iz sasvim drugog razloga (proxy, DNS, restart baze), run je
crven na `master`-u i to je tačno stanje okruženja — `report-stack-outage.mjs` i `summarize-playwright-json.mjs`
razlikuju `[stack]` od pravog pada, a `CI gate` na `master`-u tada pada. Namjerno: master crven zbog
okruženja je informacija, ne šum koji treba sakriti.

**Zašto ne dispatch poslije svakog mergea.** Dispatch je ručni korak koji se zaboravi; gate je vezan za
događaj koji ga opravdava (merge) i sam čeka deploy. Isto pravilo vrijedi i za `master`: gate se **ne** vrti
na push u Arena branch — tu stack ne sadrži branch, pa bi mjerenje bilo lažno (zato `github.ref` uslov).

## 17. `W2.56a` — mapa specova je tvrdila pokrivenost koju nije imala

**Nalaz (2026-12-01, na zahtjev vlasnika).** Komentar u `scripts/e2e-spec-selection.mjs` tvrdio je: *„an unknown
change can only cost time, never coverage"*. Izmjereno stanje: mapa je pokrivala **13 od 61** spec fajla, pa je
**30 od 41** backend modula padalo na `01,02,03,15,22,54,63`. Za dva modula taj fallback ne sadrži **nijedan**
spec koji dira modul:

| Modul | Fallback dira modul? | Spec koji ga stvarno pokriva |
| --- | --- | --- |
| `security` | **ne** (ni jedan od 7) | 37 (auth security), 47 (rate limits) |
| `sla` | **ne** (ni jedan od 7) | 07, 50, 55 |
| `users` | samo 22 (a11y) | 38, 41 |
| `reports` | 15 i 22 | 12, 17, 18, 55 |

Posljedica: **17 već zatvorenih paketa** (`W2.23`, `W2.24`, `W2.44`–`W2.53`, `W2.56`) imalo je browser kapiju koja
ih nije mogla vidjeti, iako su specovi postojali. Njihov dokaz je bio unit + real-Postgres integracija (za
`W2.56` i to je jedini ispravan nivo), ali **browser sloj je bio nula za `security` i `sla`**, a dokumentacija je
tvrdila suprotno.

**Korekcija.**

1. **Mapa je dopunjena za 21 modul**, po mjerenju (spec je onaj čiji kod stvarno poziva rute modula): `users →
   38,41`, `security → 37,47`, `reports → 12,17,18,55`, `sla → 07,42,50`, `problems → 29,30`, `changes →
   31,32`, `assets → 23,24,28`, `privacy → 20,43`, `status-page → 21`, `on-call → 44`, `knowledge-base → 34`,
   `search → 60`, `templates → 16`, `service-catalog → 42,01`, `service-onboarding → 42`, `settings → 42,43`,
   `config-versioning → 09`, `ops-health → 35`, `teams → 33`, `integration-queue → 57`, `docs → 49`. Nijedno
   pravilo ne prelazi `maxMappedSpecs` (4).
2. **`moduleRuleExemptions`**: 8 modula bez browser speca, svaki sa razlogom i vrstom —
   `separate-job` (install, setup-checklist: 51/52/53 u svom jobu), `infra` (health, observability),
   `separate-surface` (edge-extension), `covered-indirectly` (branding), `inactive-spec` (inbound-email: spec 58
   se preskače bez `E2E_VAL6_INBOUND=1`), `no-spec-yet` (**policy-packs**: 5 ruta, prava rupa u backlogu).
3. **Census guard** (`e2e-spec-selection.test.mjs`, 5 novih testova): svaki modul sa rutama u
   `backend-wiring-manifest.json` mora imati pravilo **ili** izuzetak; izuzetak koji više nije tačan (modul
   dobije pravilo) ruši build; `51/52/53` se ne smiju mapirati; unija dva modula ne smije pasti na fallback.

**Dokaz.** `node --test scripts/*.test.mjs` **141/141** (19 u modulu selektora, sa 5 novih census testova);
mapirani brojevi **13 → 41**, izuzetaka **8**.

**Šta ovo ne rješava.** `policy-packs` ostaje bez browser dokaza (`no-spec-yet`, 5 ruta) — sada je **vidljivo** u
kodu i testu, a ne prećutano fallbackom. `inbound-email` ima spec koji se preskače bez vanjskog fixtura. Retro
dokaz za 17 pogođenih paketa radi se odvojeno (dispatch nad trenutnim `master`-om), jer mapa popravlja **buduće**
runove, ne prošle.

### 17.1 Retro provjera (2026-12-01, nakon merge-a `29ea5081`)

| Run | Šta je pokrenuo | Šta je izmjereno |
|---|---|---|
| `46519821893` (PR #86) | push grane | svi poslovi zeleni; E2E `01,02,03,15,22,54,63` (diff je `scripts/` + dokumentacija → fallback), **pass** 9m49s |
| `46527486193` (master, `29ea5081`) | push na master | deploy kapija propustila (`/health` = `29ea5081`), E2E isti fallback skup, **pass** |
| `46530572400` (dispatch, `29ea5081`) | `specs=38,41,37,47,07,50,55,12,17`, `retries=0`, `max_failures=0` | **pass** 8m43s — browser dokaz za `users`, `security`, `sla`, `reports` nad **današnjim** deployem |

**Šta taj dispatch dokazuje, a šta ne.** Dokazuje da specovi sada mapirani na te module prolaze nad izgrađenim
`29ea5081` — dakle da mapiranje nije samo teorijsko. **Ne** dokazuje da su ti paketi bili ispravni u trenutku svog
merge-a: kod je od tada deployovan, a run mjeri sadašnje stanje. Devet brojeva otvara **deset** fajlova — `55`
postoji dvaput (`55-reports-sla-closeout`, `55-session-refresh-draft`), pa se broj u dispatchu ne smije čitati kao
broj fajlova.

**Granica mjerenja u ovom okruženju.** Logovi runova se iz sesije ne mogu preuzeti (`results-receiver` nije
dostupan), pa se „izvršeno je deset fajlova" ovdje oslanja na tri nezavisna znaka: korak razrješavanja brojeva u
fajlove je uspio (nepoznat broj bi ga oborio), artefakt `playwright-report` je objavljen, i trajanje (8m43s) je
nespojivo s punim skupom (61 fajl, 35–60 min). To je dovoljno za tvrdnju „retro skup je prošao", nije dovoljno za
tvrdnju „svaki test u tim fajlovima je izbrojan"; drugo bi tražilo artefakt ili log, a ni jedan nije bio dostupan.
## 18. Noćni run 46697564948 (2026-12-01): zašto `04` pada i šta dnevni CI zaista vozi

Pitanje uz ovaj run: *zašto dnevni/noćni CI pada i da li u njemu učestvuju svi specovi, uključujući nove?*
Odgovor je u dva dijela — prvi je defekt u **testu** (i u stanju stacka koje test nasljeđuje), drugi je
svojstvo samog izvršavanja.

### 18.1 Šta je palo

Run [`46697564948`](https://github.com/mudzy992/help-desk-enterprise/actions/runs/46697564948) (`schedule`, `master` @
`02f796d`): svi poslovi zeleni osim `E2E critical flows` i, posljedično, `CI gate`. U jobu **nema** anotacije o ispadu
stacka (`E2E stack unavailable`), nema watchdog prekida i nema `results.json`; jedini pad je
`04-realtime-notifications` → `expect.poll` 30 s na `EMAIL`/`EDGE_EVENT` i `expected true, received false`.
Dakle to nije infrastruktura — to je ugovor testa.

### 18.2 Šta je stvarno bilo pokvareno

Spec 04 je pitao queue jedno pitanje: *sadrži li prva strana statusa `PENDING`, `PROCESSING`, `COMPLETED`
`EMAIL` ili `EDGE_EVENT` red?* To pitanje je pogrešno u tri smjera:

| Defekt | Posljedica |
| --- | --- |
| Gleda **tri** od sedam statusa koje admin lista podržava (`integrationQueueAdminStatuses`: `PENDING`, `PROCESSING`, `COMPLETED`, `PUBLISHED_BEST_EFFORT`, `SKIPPED`, `FAILED`, `DLQ`) | Posao koji je **nastao** i pao na isporuci (istekao SMTP kvota, nedostajuća vjerodajnica) ili je preskočen čita se kao „fan-out se nije ni dogodio". Isti defekt je `36-notifications-email` već popravio za svoj statusni regex — pouka nije prenesena. |
| Ne veže se za tiket koji je test upravo kreirao | Stari `EMAIL` red sa prve strane zadovoljava test, pa zelen run ne dokazuje ništa o ovom tiketu. |
| Ne provjerava **preduvjete** fan-outa | `EMAIL` posao nastaje samo ako je queue uključen **i** `email` je u `private.integrations.queue.typesCsv` **i** ima stvarne e-pošte za isporuku (otvoren kanal `private.notifications.email.enabled` ili edge add-on). Nijedan od tih uslova nije bio dio testa — pa je pad opisivao stanje stacka, a ne proizvod. |

**Dokaz (dispatch `46752628658`, 2026-12-01).** Ciljani run `specs=04` na ovoj grani, sa ponašanjem noćnog runa
(`E2E_DISABLE_EMAIL_CHANNEL != 1`), završio je **zeleno** (`Playwright: 1 passed`), a anotacija „Outbound e-mail gate"
zabilježila je stanje koje je run naslijedio:

```
{ "requested": false, "channelBefore": false, "channelClosed": false,
  "restoredTo": null, "repairedTo": true, "at": "2026-12-01T21:53:33.924Z" }
```

`channelBefore: false` — kanal e-pošte **je bio zatvoren** na dijeljenom stacku prije ovog runa. To je zaostalo
stanje od prekinutog PR runa, i to je razlog zbog kojeg je `04` padao noću, a prolazio na PR-u.

**Zašto „često" i zašto tek noću.** Kanal e-pošte zatvara **PR gate** (`E2E_DISABLE_EMAIL_CHANNEL=1`) i vraća ga u
teardownu. Journal koji pamti originalnu vrijednost živi na **runneru** — ako se run otkaže (concurrency, timeout,
ručni cancel), teardown se ne izvrši i stack ostaje sa **zatvorenim** kanalom. Noćni run tada startuje sa stanjem koje
je ostavio tuđi prekinuti run: nema e-pošte ⇒ nema `EMAIL` posla ⇒ `04` pada bez ijedne riječi o tome zašto. PR runovi
istovremeno prolaze jer ih `concurrency: e2e-shared-stack` serijalizuje i jer njihov kanal zatvara *isti* run koji ga
i vraća.

### 18.3 Popravke

| Fajl | Šta sada važi |
| --- | --- |
| `e2e/helpers/queue-fan-out.ts` (nov) | Čiste funkcije: `queueAdminStatuses` (svih sedam), `jobsSince`, `hasFanOutJob` (posao mora biti **noviji od početka testa** i tipa `EMAIL`/`EDGE_EVENT`), `describeQueueState` (`EMAIL 2 (FAILED 2); WEBHOOK 1 (PENDING 1)`), `describeFanOutPreconditions` (queue/kanal/edge iz `GET /settings`). |
| `e2e/tests/04-realtime-notifications.spec.ts` | Poll čita **sve** statuse, tvrdi fan-out za **ovaj** tiket (`createdAt >= startedAt`) i pri padu ispisuje stanje queue-a, status workera i preduvjete — umjesto `expected true`. Pad isporuke više nije pad fan-outa; **nedostatak** posla ostaje pad. |
| `e2e/helpers/outbound-email-gate.ts` | Noćni run **pročita** kanal koji nasljeđuje i, ako je zatvoren, **ponovno ga otvori** uz read-back i anotaciju (`repairedTo: true`). Journal ostaje na runneru, ali noćni više ne startuje iz tuđeg ostatka. |
| `e2e/unit/queue-fan-out.spec.ts` (nov) + `unit/outbound-email-gate.spec.ts` | Offline dokaz: sedam statusa, ignorisanje starijeg reda, neparsirajući timestamp, opis stanja, preduvjeti; noćna reparacija, neuspješno čitanje ne obara run. Ukupno **38** offline testova E2E sloja. |

### 18.4 Da li dnevni CI vozi sve specove?

Da — i to je svojstvo, ne lista. Noćni run (`schedule`, ili `workflow_dispatch` bez `specs`) ne prosljeđuje **nikakav**
filter Playwrightu, pa se izvršava svaki fajl iz `e2e/tests`; novo napisan spec ulazi **bez** izmjene bilo koje liste.
Dvije stvari to kvare ako se ne čuvaju:

* `testIgnore` u `e2e/playwright.config.ts` isključuje **samo** install-wizard trio `51`–`53` — on ima svoj config i
  svoj job (`E2E install wizard`, `install_spec=51|52|53`). U noćnom runu su ta tri speca `skipped`, po ugovoru;
* `specs=<broj>` je **broj**, pa dva fajla sa istim brojem čine ga dvosmislenim. Danas postoje dva takva para
  (`54-dashboard` / `54-shell-responsive`, `55-reports-sla-closeout` / `55-session-refresh-draft`); oba voze noćni
  run, ali `specs=54` i `specs=55` u trijaži i PR mapi biraju oba fajla.

Novi guard `scripts/e2e-spec-completeness.test.mjs` (**4**, u `Frontend build + test` jobu) zato tvrdi: svaki spec je
ili u punom runu ili objašnjen kao install-wizard; isključenja ima tačno tri; **novi** duplikat broja je odbijen
(postojeća dva su zapisana kao svjesna odluka); i puni run vozi `fajlovi − 3` speca (danas **60** od **63**).

### 18.5 Šta ovaj paket ne tvrdi

* Ispad stacka (`STACK OUTAGE`, „Merged revision is not live") se ne popravlja kodom — watchdog i trijažna
  klasifikacija su ostali isti.
* Ako noćni run i poslije reparacije padne na `04`, anotacija sada imenuje **koji** preduvjet nedostaje (queue
  uključen / `typesCsv` / kanal / edge). To je dijagnoza, ne garancija zelenog runa.
* Duplikati `54`/`55` nisu preimenovani: to je izmjena dvaju fajlova plus PR mape, i ostaje svjesna odluka, ne
  posljedica renaminga.

## 19. `14-time-tracking` i `TIME_LOG_OVERLAP` (2026-12-11): server je bio u pravu, fixture nije

### 19.1 Šta se dogodilo (s dokazima)

| Run | Ref | Rezultat |
| --- | --- | --- |
| `48753004148` | `master` (dispatch, `specs=14`) | jedan ispad stacka (60 min) + dva prolaza (`130 pass` ukupno kroz sve fajlove), `14` pao |
| trijažni dispatch `48779369322` | `master`, `specs=14`, `retries=0` | pad u **37,5 s**, `expect(received).toBeTruthy()`, requestId `f5765986-…` |

Detalj je došao iz TEMP check-run-a („E2E failure summary"), ne iz loga: `gh run view --log-failed`
za ovaj job vraća `EOF`. Poruka servera: `TIME_LOG_OVERLAP`.

### 19.2 Uzrok — nije „flaky", nego dvije odluke koje se sudaraju

`findOverlappingTimeLog` (`backend/src/modules/tickets/time-tracking/time-log-guards.ts:21`) odbija **svaki**
novi segment iste osobe koji se presijeca sa **bilo kojim** njenim segmentom, na **bilo kojem** tiketu. To je
ispravno: dva preklopljena segmenta su greška u podacima, ne preferencija korisnika — frontend je već mapira u
`tickets.timeTracking.errors.overlap` (`frontend/src/lib/time-tracking/map-time-tracking-error.ts:7`),
`run()` vraća `false` (`use-ticket-time-tracking.ts:80-97`), a dijalog **ostaje otvoren** sa popunjenim poljima
(`ticket-time-tracking-panel.tsx:178`).

Neispravan je bio **fixture**: spec je termin računao iz zidnog sata (`now − 3 dana`, 30 minuta) i pomicao ga
samo po `testInfo.retry`. Novi run startuje sa `retry = 0`, pa je tražio **isti** termin kao prethodni run — a
prethodni red je ostao u bazi, jer `globalSetup`-ov `stopRunningTimer()` zatvara samo **otvoreni** timer, a
`cleanup-e2e-data.sql` ne dira `TicketTimeLog` i ne vozi se između runova. Zato je pad bio deterministički na
ponovljenom runu, a ne slučajan.

### 19.3 Popravke (V1 + V2 + V3)

| Fajl | Šta sada važi |
| --- | --- |
| `e2e/helpers/time-tracking.ts` (nov) | `manualSlotForRun({ now, runId, attempt })`: termin je funkcija **runa** (`GITHUB_RUN_ID`, bez njega minute), 36–60 h unazad kroz 24 h raspona, sekunde odsječene; `attempt` pomjera **dalje u prošlost** u koracima od 30 min, ograničeno na 3 pomaka (max 61,5 h — unutar zatečenog `maxBackdateDays`). Uz to `isTimeLogOverlap()` i `deleteTimeLogEntry()`; Postojeći `stopRunningTimer()` ostaje kakav je bio (zatvara samo otvoreni timer). |
| `e2e/tests/14-time-tracking.spec.ts` | **V1**: termin iz runa, pa dva runa ne traže isti slot. **V2**: 409 `TIME_LOG_OVERLAP` nije pad — test **tvrdi** da je poruka vidljiva (`role="alert"`) i da dijalog još radi, pa pomjeri slot i pošalje ponovo (najviše 4 pokušaja). **V3**: na kraju, prije `RESOLVED`, spec **obriše vlastiti** ručni red (`DELETE /tickets/:id/time-logs/:timeLogId`, soft delete) i tvrdi da ga više nema u listi — gotov run ne ostavlja zauzet slot. |
| `e2e/unit/time-tracking-slot.spec.ts` (nov) | Offline dokaz (8 testova): isti run ⇒ isti slot; četiri runa ⇒ četiri različita slota; 200 slotova u granicama `[36 h, 3 dana)`; svaki `attempt` ide tačno 30 min unazad; `attempt` van opsega se steže; sekunde/milisekunde su nula; rad bez `GITHUB_RUN_ID`; `isTimeLogOverlap` prihvata samo `TIME_LOG_OVERLAP`. Ukupno **46** offline testova E2E sloja (bilo 38). |

### 19.4 Dokaz

* `cd e2e && npx tsc --noEmit -p tsconfig.json` — 0 grešaka.
* `cd e2e && npx playwright test -c unit/playwright.config.ts` — **46 passed** (38 + 8 novih).
* Dva uzastopna dispatch-a `specs=14, retries=0` na istoj grani: prvi mora proći sa **slobodnim** slotom, drugi
  dokazuje da prvi nije ostavio zauzet slot.

### 19.5 Šta ovaj paket ne tvrdi

* Ne tvrdi da je `TIME_LOG_OVERLAP` ikada bio bug u proizvodu — naprotiv, §19.2 pokazuje da je odbijanje
  kontrolisano i da ga UI prikazuje; popravljen je **fixture**, ne pravilo.
* Ne čisti redove koje ostavi **prekinuti** run (cancel/timeout prije `finally`-ja): za to služe raspon slotova i
  ograničeni retry, a ne garancija prazne baze.
* Ne mijenja `cleanup-e2e-data.sql`: brisanje `TicketTimeLog`-a bi uticalo na izvještaje drugih specova.

## 20. Dnevni run 48820204800 (2026-12-11): 50 minuta bez stacka, pa plafon posla

### 20.1 Šta se dogodilo

Noćni (`schedule`) run `48820204800` na `82fb02f` pokrenut je u 16:01. Kapije su prošle — **Backend build + test**,
**Backend PostgreSQL + Redis integration**, **Frontend build + test**, **Docs guard**, **Backend container + supply
chain** — a browser job nije završio:

| vrijeme (UTC) | šta |
| --- | --- |
| 16:09:34 | `E2E critical flows` startuje (iza kapija) |
| 16:13:55 – 17:03:56 | `GET /health` pada **50 minuta**; probe timeline to bilježi kao `STACK OUTAGE` |
| ~17:04 | watchdog (`scripts/run-e2e.mjs`) zaustavlja Playwright; `results.json` **nikad nije napisan** |
| 17:39:58 | GitHub **otkazuje** job na plafonu `timeout-minutes: 90`; run završava kao `cancelled` |

TEMP check-run to imenuje doslovno: `STACK OUTAGE — infrastructure, not a code regression`, `recovered before the job
ended: no`, `Playwright was stopped by the stack watchdog … the rest of the suite did not run`.

### 20.2 Jedini test koji je pao — i zašto nije regresija

U zapisu je jedan error context, `10-forward-cross-ou.spec.ts` → `PUT /settings/batch`:
`INVALID_CREDENTIALS … requestId cf34e350-…`. To je klasa iz §12: stack je bio mrtav (i vraćao se) u tom prozoru, pa je
sesija aktera koju je test dobio prije ispada bila nevažeća poslije. **Nijedan test nije pao izvan prozora ispada**, i
nijedan nije ni izvršen poslije njega — suite je bila zaustavljena.

Isti dan, sljedeći master run `48841211920` (merge `d71fb10`, `W3.84`) vozi **28 specova: 28 prošlo, 0 palo, 0 flaky**
(583 s) na istom stacku. To je ono što razlikuje ispad infrastrukture od regresije: isti kod, isti stack, drugo vrijeme.

### 20.3 Nalaz koji ostaje otvoren (kandidat za mali CI paket)

Watchdog **zaustavi** Playwright, ali **korak 12 se ne vraća** — job visi do plafona od 90 minuta i tek tada bude
otkazan. Posljedice su praktične, ne kozmetičke:

- run izgleda kao `cancelled`, a ne kao `failure` sa imenovanim uzrokom, pa trijaža mora čitati TEMP check-run da bi
  saznala da je stack bio mrtav;
- 30+ minuta runnera se potroši na ništa;
- `results.json` ne postoji, pa izvještaj nema ni djelimične rezultate (samo error contexte koje je Playwright uspio
  upisati).

Ovo **nije** popravljeno u `W3.84` (paket je backend nalaz, `BA-clog-20`). Popravljeno je u zasebnom test-only paketu
istog dana — v. **§21**.

## 21. Zaustavljen run završava sa 86, ne na plafonu posla (2026-12-11)

### 21.1 Šta je popravljeno

Noćni run `48820204800` (§20) imao je dvije polovine: stack je bio mrtav (infrastruktura) **i** wrapper nije izašao
(posljedica u CI sloju). Prva se ne popravlja kodom; druga je popravljena ovdje.

| veza | šta sada važi |
| --- | --- |
| `settleAfterAbort` | Poslije abort-a: SIGKILL na grace-marki (`E2E_STACK_KILL_GRACE_MS`, 20 s) i — ako dijete još postoji — prekid čekanja `E2E_STACK_ABORT_EXIT_MS` (15 s) kasnije. Wrapper ne čeka `exit` događaj koji se ne mora dogoditi. |
| `E2E_STACK_ATTEMPT_CEILING_MS` (75 min) | Gornja granica **jednog** pokušaja. Probe prag hvata stack koji je *mrtav*; ne hvata stack koji **flapuje** (nekoliko promašaja, pa odgovor, pa opet promašaji) jer svaki odgovor resetuje niz. Plafon pokušaja zaustavlja takav run. |
| `attemptExitCode` | Zaustavljen pokušaj nema svoj verdikt: djetetov kod je tada artefakt **našeg** SIGTERM-a, pa job vidi **86** (`EXIT_STACK_OUTAGE`) umjesto `1` koji liči na pao test. |
| `runSuiteAttempts` | Plafon je **konačan**: nema retry-a, jer bi drugi pokušaj od 75 min prešao plafon posla. |
| `stack-watch.json` | `stopReason: 'stack-outage' \| 'attempt-ceiling'` — izvještaj kaže **koja** granica je pukla, ne samo da je run stao. |
| `e2e/unit/playwright.config.ts` | `testIgnore: ['fixtures/**']` — fixture spec koji spava dva minuta se ne skuplja kao test (uhvaćeno u istom paketu: 49 skupljenih, 1 pao). |

### 21.2 Dokaz

| provjera | rezultat |
| --- | --- |
| `node --test e2e/scripts/run-e2e.test.mjs` | **22/22** (13 zatečenih + 9 novih: settlement, plafon, `attemptExitCode`, konačnost plafona) |
| `npx playwright test -c unit/playwright.config.ts` | **48/48** (46 zatečenih + 2 nova crna-boks testa wrappera), 18,5 s |
| živi dokaz, put A (prag proba) | `E2E_STACK_FAILURES_TO_ABORT=2` → **exit 86** za **2 s**, `stopReason: stack-outage` |
| živi dokaz, put B (plafon) | `E2E_STACK_ATTEMPT_CEILING_MS=3000` + prag 999 → **exit 86** za **3 s**, `stopReason: attempt-ceiling`, `no retry` |
| **crveni dokaz** (stari wrapper iz `git show HEAD`) | isti uslovi, `timeout 45` → alat **nije izašao** (`124`), probe nastavile do 44/999 → to je ponašanje koje je držalo job 36 min |

### 21.3 Šta ovaj paket ne tvrdi

- **Ne tvrdi uzrok zastoja od 36 minuta.** Log joba nije bio dohvatljiv (`gh run view --log` vraća `EOF`), a artefakt sa
  `stack-watch.json` nije bilo moguće skinuti sa storage-a runnera. Zato su obje strane te nejednakosti zatvorene
  granicama: i „dijete ne umire" i „stack flapuje" sada završavaju istim, imenovanim ishodom.
- **Ne mijenja verdikt.** Run koji padne na testu i dalje je crven sa kodom djeteta; 86 znači „zaustavljeno, stack kriv".
- **Ne dira retry.** Jedan pošten retry poslije ispada ostaje (`E2E_STACK_OUTAGE_RETRIES=1`); samo plafon nema retry.

## 22. Master run `48884426622` (2026-10-29): stack nije bio živ, pa gate nije ni počeo

`W3.85` (`BA-security-audit-webhook-10`, PR [#176](https://github.com/mudzy992/help-desk-enterprise/pull/176), merge `09e8a41`)
je **tačno tamo gdje je merge pao**: pre-merge matrica je zelena (Backend build + test 5m37s, PostgreSQL + Redis 20m54s,
E2E 10m30s, k6 8m7s), a **post-merge** run je pao u prvom koraku `E2E critical flows` — `Wait for the merged revision to be
deployed` — tri puta zaredom, svaki sa 41 probom:

| pokušaj | trajanje | odgovor `/health` |
| --- | --- | --- |
| prvi | 422 s | 503 |
| rerun (prvi) | 426 s | 503 |
| rerun (drugi) | 421 s | 503 |

Reporter je precizan: *„The stack never reported the merged commit; the deploy failed, is still running, or Coolify built
another revision. The browser gate did not run."* Nijedan test se nije izvršio (`results.json` ne postoji), pa run **nije**
dokaz o ponašanju aplikacije — niti u jednu stranu.

### 22.1 Zašto ovo nije regresija iz `W3.85`

`/health` u aplikaciji je **čista liveness proba** (`health.controller.ts:77`): vraća `{ status: 'ok', commit, startedAt }`
i **nikad** ne postavlja 503 — 503 vraćaju samo `/health/ready` i `/health/worker` (`:90`, `:97`). Dakle 503 na `/health`
dolazi **ispred** aplikacije (edge proxy bez živog upstreama), a ne iz njenog koda.

Nespojivost šeme, koja bi bila najvjerodostojniji sumnjivac poslije paketa sa migracijom, izgledala bi drugačije: `/health`
bi odgovorio **200**, a `/health/ready` 503 — i to zbog `schemaCompatibilityQuery()`, koji traži tačno
`20280116120000_w385_audit_webhook_reconciliation`. Ta ista provjera je u pre-merge runu prošla na pravom Postgresu
(`db:migrate:release` + `prisma migrate status`, job `48876879841` / `150308060848`, ✓ 20m54s), pa je migracija
primijenjena i sentinel usklađen.

### 22.2 Šta ostaje

- Verdikt ostaje **crven**: gate se nije izvršio, a „nije se izvršio" nije „prošao" (§20, §21).
- Kad stack ponovo odgovori 200 na `/health`, `gh run rerun 48884426622 --failed` pušta isti gate bez novog merge-a; ako
  Coolify i dalje ne završava rebuild, problem je u deployu, ne u ovom repozitoriju.
- Ovo je ista klasa kao §2.1 i §20: **stack, ne kod**. Razlika je u dokazu — tamo je proba padala na `UND_ERR_CONNECT_TIMEOUT`,
  ovdje edge odgovara 503, što znači da DNS i TLS rade, a upstream ne.
