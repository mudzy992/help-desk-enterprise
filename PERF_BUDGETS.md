# Performance budžeti (SLO) i kapije

Faza 4.2, plan §4.2. Ovaj dokument je **jedini izvor istine** za granice koje
performanse moraju zadovoljiti. Svaki broj u tabeli je ili (a) izmjeren i citira
izvještaj iz `perf/results/`, ili (b) eksplicitno označen kao **kod-nalaz** — onda
vrijedi aritmetika iz izvještaja, a ne mjerenje.

Kapija u CI-ju je `.github/workflows/perf-smoke.yml` (k6 smoke, 200 VU / 5 min,
Postgres + Redis service containeri). Prag je **blokirajući**: crven pipeline =
regresija se ne spaja.

## 1. SLO tabela

| Metrika | Budžet | Stanje nakon F3 | Izvor brojke |
|---|---|---|---|
| P95 bilo kojeg read endpointa | < 200 ms | **staging 2026-09-25, 100k tiketa, 200 VU: lista 46 · detalj 29 · unread 23 · dashboard 16 ms ✔; pretraga 763 ms ⚠ (poznati izuzetak, §5)** — ranije: nije mjereno (kod-nalaz) | `perf/results/after-f3-2026-09-24.md` §5 — okruženje bez k6/Postgres/Redis/LB; struktura dokazana (paginacija, agregati, keš), mjeri se prvim `k6 run perf/full.js` |
| `GET /services?take=100` (BA-10) | P95 < 200 ms; ≤10 SQL statementa u catalog page readu (bez auth middlewarea); payload ≤1 MiB | **BA-10 metrike zelene; puni Perf smoke na zadnjem SHA nije zelen.** Run [41429752537](https://github.com/mudzy992/help-desk-enterprise/actions/runs/41429752537), SHA `1708fd53c05bf526f0aed22e40bdc36191f62f32`, prošao je sve pragove (service p95 23.12 ms, payload 111.16 KB, contract bez grešaka). Noviji run [41431538128](https://github.com/mudzy992/help-desk-enterprise/actions/runs/41431538128), SHA `039992064bfea250d95a1b8fc177b59dd3bdf239`, pao je samo na search p95 505.82 ms i ticket-message p95 1320.14 ms; BA-10 je i dalje prošao: p95 **42.00 ms** (max 2586.01), payload p95/max **111.16 KB**, 1200 zahtjeva, contract bez grešaka. PostgreSQL suite potvrđuje ≤10 statementa po catalog page readu. `/services` route avg 10.002 SQL/zahtjev uključuje auth/principal-context; global avg 2.093/48044 (p95 7, max 34) prolazi gate 2.1. Najnoviji automatski smoke [42289613508](https://github.com/mudzy992/help-desk-enterprise/actions/runs/42289613508), SHA `d17b233`, i dalje prolazi BA-10 latenciju/payload/contract, ali pada samo globalnu DB-query kapiju; trace i raspodjela su u §5.3. Pragovi nisu mijenjani. | P95 koristi postojeću read kapiju iz §4.2; generated-Prisma/PostgreSQL suite provjerava catalog sloj i bajtni limit; `perf/smoke.js` mjeri HTTP rutu |
| P95 bilo koje mutacije | < 400 ms | **staging 2026-09-25, 200 VU: poruka 308 ms ✔** (raste s opterećenjem: 173 → 308 ms od 20 do 200 VU) | §5 |
| DB upita po HTTP zahtjevu | cilj ≤ 2,0 prosječno (engineering cilj); CI kapija **3,24** (2,697 × 1,2 = 3,2364, zaokruženo naviše) | **Prva CI mjera s kompletnom instrumentacijom W1.13:** run [49360750578](https://github.com/mudzy992/help-desk-enterprise/actions/runs/49360750578), 51.466 seedanih aplikacijskih zahtjeva, prosjek 2,697 (p95 8, max 60); svih 12 k6 latency/HTTP pragova prošlo je. Raniji baseline 1,752 i kapija 2,1 (§5.2) koristili su brojač koji je propuštao Prisma interactive-transaction klijente, pa nisu uporedivi s novim `db_queries_per_request`. Uz eksplicitno odobrenje korisnika (2026-10-29), gate je recalibrisan po istom pravilu baseline × 1,2; DB query target 2,0 ostaje aspiracijski, ne blokirajući prag. Detalji i odluka: §5.5. Historija 18,4 → 8,7 → 5,0 → 1,752 odnosi se na staru, nepotpunu mjeru. **Pouka:** prazna baza daje lažno niske brojke — mjeri se samo na seedanim podacima | `db_queries_per_request=` iz `api.log` (F0 middleware), sada uključuje `PoolClient.query` iskaze i `BEGIN`/`COMMIT` po W1.13. Ranije smanjenje: dijeljeni settings snapshot, keš scope kataloga, kratki spoj za povjerljive tikete, raw upit za SLA + CSAT i opcija A grupnih notifikacija. |
| DB QPS ukupno | < 1.000 uz pool 40 | nije mjereno | pool 40 / worker 10 (`DB_POOL_MAX`, F1.4); after-f1 §1 |
| SLA scan ciklus | < 15 s @ 100k otvorenih | kod-nalaz: 2 statementa po ciklusu, `LIMIT 2000` | after-f2 §2.1 — due-only `nextDueAt` upit + batch `IN`; index `(resolutionCompletedAt, nextDueAt)` |
| WS emit-ova / s | < 500 | kod-nalaz: ≈ 50/s (flag `off`) vs ≈ 2.040/s prije | after-f3 §2 — grupa od 200 ne dobija puni payload nego `group.feed-changed` < 200 B; metrika `ws_emits_*` je u logu |
| WS emit-ova / s — **notifikacije** | < 500 sve zajedno | **riješeno opcijom A** (2026-09-24): događaj za grupu = **1 red** u `Notification` (`groupId`, `excludedUserIds`) i **1 emit** u sobu grupe, neovisno o broju članova; čitanje po korisniku kroz `NotificationReceipt`; badge keš poništava se jednim `INCR` epohe grupe | `notifications/fan-out/insert-group-notification.ts`, `publish-created-notifications.ts`, `unread-count-cache.ts`; migracija `20260924180000_group_notifications` |
| Dashboard payload | < 100 KB | **staging: 0,6 KB ✔**; agregatni summary, Redis keš **60 s** (`REPORT_SUMMARY_CACHE_TTL_SECONDS`, odluka vlasnika 2026-09-25) + single-flight | after-f2 §2.4 — `GET /reports/dashboard/summary?scope=`, `GET /reports/sla/summary` |
| Pretraga: zahtjeva po unosu | 1 | kod-nalaz: 1 zahtjev po unosu (AbortController + debounce) | after-f1 §2 + after-f3 §3 — `GET /search?q=…` |
| Frontend zahtjevi po sesijskoj ruti | katalog ≤ 1 / staleTime | kod-nalaz: React Query keš (`queryKeys.*`, `staleTime` u `frontend/src/lib/query/query-client.ts`) umjesto ponovnog poziva po mountu | after-f3 §3 |

| Metrika | Budžet | CI prag (smoke) | Zašto takav prag |
|---|---|---|---|
| k6 error rate (2.800 VU, 30 min) | < 0,5 % | < 1 % | budžet × 2 za dijeljene CI runnere i hladan JIT — komentar u `perf/config.js::ciThresholds` |
| P95 read (CI) | < 200 ms | < 500 ms | budžet × 2,5: nema izmjerenog P95 iz F3 (kod-nalaz), pa se prag veže na budžet; iron rule „mjereno × 1,5" primjenjuje se na prvom CI runu s pravim brojkama |
| P95 mutacija (CI) | < 400 ms | < 1.000 ms | isto, budžet × 2,5 |
| avg `db_queries_per_request` (CI) | ≤ 2,0 (aspiracijski cilj; neblokirajući) | ≤ **3,24** (`DB_QUERY_BUDGET`) | korisnik je odobrio rekalibraciju 2026-10-29: kompletna W1.13 mjera 2,697 × 1,2 = 3,2364, zaokružena naviše na 3,24; izvor run [49360750578](https://github.com/mudzy992/help-desk-enterprise/actions/runs/49360750578), 51.466 zahtjeva. Stari gate 2,1 računat je nad nepotpunim brojačem i nije uporediv; vidjeti §5.5. Provjerava se iz `api.log` u CI koraku. **Bootstrap (`/install/*`, `/health`, `/auth/login|logout|refresh`) se izuzima iz kapije** — vrti se jednom po stacku odnosno po sesiji (`setup()`), pa nije dio profila opterećenja; ispisuje se odvojeno u istom koraku. Izmjereno: `POST /auth/login` ≈ 9 upita (2026-09-24) — nije u SLO tabeli, ali stoji u PR komentaru da se cijena vidi |

## 2. Kako se mjeri

```bash
# Puni profil (2.800 VU / 30 min) — zaključna kapija programa
k6 run perf/full.js                       # izvještaj: perf/results/<REPORT_LABEL>.{json,md}

# CI profil (200 VU / 5 min) — isti pragovi koje vidi CI
PERF_PROFILE=ci k6 run perf/smoke.js

# Broj upita po zahtjevu (dev/staging; u produkciji WARN ostaje isključen)
DB_QUERY_METRICS=true DB_QUERY_BUDGET=3 DB_QUERY_BUDGET_WARN=true npm run start:prod
grep query_budget_exceeded api.log | tail -20     # request_id=… path=… budget=3
```

## 3. Pravila

1. **Budžet se ne popušta samo da bi CI prošao.** Svaka promjena traži eksplicitnu
   ljudsku odluku i mora ostati zapisana ovdje (red u tabeli + dokaz + razlog + datum).
   Kad se promijeni definicija mjere, prvo se uzima nova reprezentativna baza; prag i
   komentar se ažuriraju zajedno u `.github/workflows/perf-smoke.yml`. K6 pragovi ostaju
   definisani u `perf/config.js`.
2. **Novi endpoint ili novi emit dolazi s budžetom u opisu PR-a** — broj upita po
   zahtjevu i očekivani payload; ako nema broja, PR nije spreman.
3. **Mjerenje prije tvrdnje.** Kod-nalaz (kao svi redovi „nakon F1/F2/F3") je
   privremen dok se ne pokrene `k6 run perf/full.js`; prvi izvještaj prepisuje
   kolonu „stanje" stvarnim brojkama.
4. **Kapija je blokirajuća, artefakti ostaju.** `perf-smoke.md` + `api.log` se
   uploaduju uz svaki run (30 dana) — regresija se analizira bez ponovnog pokretanja.
5. **Query budžet**: u produkciji je brojač uključen (`DB_QUERY_METRICS=true`), a
   upozorenje isključeno (`DB_QUERY_BUDGET_WARN=false`); u CI/stagingu je uključeno.
   Upozorenje sadrži `request_id` i `path`, pa se iz njega ide direktno na uzrok.

## 4. Verifikacija F4.2

- CI: `.github/workflows/perf-smoke.yml` — servisi, migracije, seed, build, API,
  `k6 run perf/smoke.js` s `PERF_PROFILE=ci`, provjera query budžeta iz loga,
  artefakti; pad praga = crven job.
- Regresija se dokazuje namjerno: PR koji podigne prosjek `db_queries_per_request`
  iznad aktuelnog `DB_QUERY_BUDGET` (**3,24**, W1.13 complete-counter baseline) ili P95
  preko praga mora pasti — vidi `ops/quarterly-perf-review.md` §4.
- Kvartalno: `ops/quarterly-perf-review.md` (puni load test + revizija indeksa i
  ekspanata tabela).

## 5. Staging mjerenje C (2026-09-25)

Okruženje: Coolify, jedna API instanca (`DATABASE_POOL_ROLE=api`, pool 40,
statement timeout 5 s), Postgres i Redis na istom hostu; **k6 radi na istom
serveru** (dijeli CPU — brojke su konzervativne). Seed: 100.000 tiketa, 10 %
otvorenih, 12 OU / 3 grupe (`ops/sql/seed-large-dataset.sql`, glavni profil).
`SEARCH_TERM=SEED-0012`, `TICKET_IDS` = 50 tiketa iz agentovih grupa.

| VU (aktivnih) | Zahtjeva / 3 min | Greške | Lista | Detalj | Poruka | Unread | Dashboard | Pretraga | DB upita/zahtjev |
|---|---|---|---|---|---|---|---|---|---|
| 20 (14) | 2.043 | 0 % | 48 | 24 | 173 | 14 | 10 | 105 | 1,43 |
| 50 (35) | 4.852 | 0 % | 42 | 23 | 252 | 16 | 11 | 453 ⚠ | 1,29 |
| 100 (71) | 9.715 | 0 % | 43 | 24 | 270 | 16 | 11 | 316 ⚠ | 1,26 |
| 200 (140) | 18.960 | 0 % | 46 | 29 | 308 | 23 | 16 | 763 ⚠ | 1,25 |

P95 u ms; izvještaji `perf/results/staging-c-{20vu-v5,50vu,100vu,200vu}.{json,md}`
na serveru. Nijedan 5xx ni na jednoj stepenici (~90 zahtjeva/s na 200 VU).

**Put do ovih brojki** (prvi run 2026-09-24 je pao na 20 VU s 500 — iscrpljen pool):

| Nalaz | Popravka | Commit |
|---|---|---|
| Dashboard: 8 paralelnih COUNT-ova nad vidljivim skupom | 1 groupBy + 3 COUNT, single-flight, keš 60 s | `542cc2d`, `bf571c1` |
| Sidebar counts bez keša | single-flight + 5 s (`TICKET_COUNTS_CACHE_TTL_MS`) | `542cc2d` |
| Lista: puni `COUNT(*)` na svakoj stranici (~350 ms) | COUNT do 10.001 („10 000+"), keš po korisniku+filteru 30 s (`TICKET_LIST_TOTAL_CACHE_TTL_MS`) | `542cc2d`, `97db249` |
| Unread badge brojao ~50k SLA notifikacija | COUNT do 1.000 (zvonce ionako „9+") | `be15ff4` |
| Pool/statement timeout → 500 | 503 `DATABASE_BUSY` + `Retry-After` | `542cc2d` |
| DELETE tiketa O(n²): self-FK `reopenedFromTicketId` bez indeksa | indeks + migracija `20260924200000` | `478bb5f` |
| k6: tok agenta s tokenom podnosioca (403), prazan inbox (detalj p95 = 0) | agent token; fallback na `TICKET_IDS` | `c187e38`, `bf571c1` |

**Poznati izuzetak — pretraga.** Plan je ispravan (BitmapOr preko oba trigram
indeksa, povjerljivi podupiti se ne izvršavaju; 31 ms pojedinačno). Trošak je CPU
trigram indeksa za pojam čiji su trigrami u svim redovima (`SEED-…`, isto vrijedi
za djelimičan broj tiketa u produkciji), a jedan korak pretrage ga plaća 3–4 puta
(lista s `q`, njen COUNT, `/search`). Backlog: (1) brza putanja za unos koji liči na
broj tiketa (prefiks preko btree), (2) bez COUNT-a u listi kad je zadan `q`.

**Otvoreno:**
- 800 VU: jedna instanca na dijeljenom hostu to ne može pošteno izmjeriti
  (dial timeout na Traefiku, k6 bez ramp-upa). Mjeri se s više API replika, k6 na
  zasebnoj mašini i ramp-upom.
- SLA notifikacije: ~22 `ticket.sla` notifikacije po prekoračenom tiketu (170k za
  7,6k tiketa) — provjeriti primaoce i deduplikaciju.
- Prva poruka na tiketu: 38–41 DB upit (SLA prvi odgovor + notifikacije); sljedeće 4–5.

### 5.1 Ponovljeno mjerenje nakon popravki (2026-09-25, backend 3295074)

Seed: 100 000 tiketa, 10 % otvorenih, 504 dospjela SLA stanja (5,04 %), 12 OU / 3 grupe.

**Zvanični broj = run s `RAMP_UP`** (`k6 run -e VU=200 -e RAMP_UP=60s -e DURATION=3m …`).
Bez ramp-upa 140 VU u istoj sekundi pogodi sve keševe po korisniku hladne
(dashboard `GROUP BY` do 2 s, ograničeni COUNT liste do 1,3 s) i pretraga/poruke
čekaju na pool — to je artefakt testa, pravi korisnici se ne prijave u istoj sekundi.

| Metrika (p95) | Budžet | 200 VU bez ramp-upa | **200 VU, RAMP_UP=60s** |
|---|---|---|---|
| GET /tickets | 200 ms | 43 ms | **39 ms** |
| GET /tickets/:id | 200 ms | 26 ms | **23 ms** |
| GET /search | 200 ms | 243 ms ⚠ | **25 ms** |
| POST poruka | 400 ms | 412 ms ⚠ | **50 ms** |
| unread-count | 200 ms | 19 ms | **17 ms** |
| dashboard summary | 200 ms | 14 ms | **12 ms** |
| Greške | 0,5 % | 0 % | **0 %** |
| Payload lista / dashboard | 100 KB | 51,6 / 0,6 KB | 51,6 / 0,6 KB |
| WS emitovi | < 500/s | ~11/s | — |
| SLA scan ciklus | < 15 s | 22–137 ms | — |

Pretraga ranije (prije 623d4f4): p95 763 ms na 200 VU.

Preostali spori upiti u stabilnom stanju: ~8/min (>100 ms), to su osvježavanja
keša dashboarda/brojača po korisniku (TTL 60 s / 30 s); ne utiču na p95.
Ako broj korisnika jako poraste, sljedeći korak je da dashboard `GROUP BY` broji
samo otvorene tikete (mijenja prikazane brojke — traži odluku).

### 5.2 Kapija DB upita spuštena na 2.1 (2026-09-25)

CI perf-smoke (nakon 3295074): **1.752** upita/zahtjev preko 55 615 aplikacijskih
zahtjeva (ranije 2.084). Po pravilu *kapija = najbolje izmjereno × 1,2*:
1.752 × 1,2 = 2.10 → `DB_QUERY_BUDGET=2.1` (perf-smoke.yml, collect-staging-numbers.sh).
Cilj ostaje 2.0. Najskuplje rute: prva poruka 3.93, `/tickets/inbox` 3.01, `/search` 3.00.

### 5.3 Ponovljeni CI query-budget pad i `/services` trace (2026-11-06)

Automatski Perf smoke [42289613508](https://github.com/mudzy992/help-desk-enterprise/actions/runs/42289613508), SHA `d17b233`, izmjerio je prosjek od **2,128** DB upita preko **50.597** aplikacijskih zahtjeva (p95 3, max 34) i pao samo nepromijenjenu kapiju **2,1**. K6 latencijski/payload/contract pragovi su prošli: `/services?take=100` p95 46,72 ms, max 233,14 ms, payload 112,42 KB, contract greške 0. Prethodni automatski run [42286710922](https://github.com/mudzy992/help-desk-enterprise/actions/runs/42286710922) bio je 2,119 / 51.084 zahtjeva; prije njega [42284647232](https://github.com/mudzy992/help-desk-enterprise/actions/runs/42284647232) bio je 2,127. Ovaj ponovljeni nalaz prethodi i nije pripisan BA-13; smoke ne poziva test-email rute.

Najnoviji route volumen i prosjeci: `/tickets` 2,471 / 10.389; `/notifications/unread-count` 2,122 / 10.628; `/reports/dashboard/summary` 1,080 / 9.998; `/tickets/inbox` 2,006 / 8.677; `/services` 10,002 / 1.258; `/search` 3,017 / 238. Zato `/services` jeste veliki ponderisani doprinos — oko 2,5 % zahtjeva i 0,249 upita po zahtjevu globalnog prosjeka — ali nije jedini route iznad 2,1 (`/tickets` i `/notifications/unread-count` su takođe iznad), pa podaci ne potvrđuju ekskluzivan uzrok.

Ograničeni trace bez vrijednosti upita, dodat u workflow na `d17b233`, potvrđuje 10 SQL statementa po `/services` zahtjevu: 1 `UserSession` za auth/principal-context, 2 `Service` (count + page), 2 `ServiceDowntimeWindow`, te po 1 `Ticket`, `ServiceIncidentService`, `FormVersion`, `ServiceCategory` i `ServiceOnboarding`. Oznake keša principal-context nisu SQL. Dakle BA-10 katalog read je **9** statementa (ispod limita ≤10 koji isključuje auth); HTTP ruta ukupno je 10. Jedan statement manje po svakom od 1.258 `/services` zahtjeva projektuje prosjek na približno **2,103** — i dalje iznad kapije; to je aritmetička procjena, ne izmjerena popravka. Kapija 2,1 i cilj 2,0 nisu mijenjani; ciljna baza nije korištena ni mijenjana. Automatski Perf workflow je koristio samo svoje disposable CI servise i izvršio postojeći migration step nad tom privremenom bazom; nije bilo ručnog CI/E2E dispatcha. Zaključak: podaci pokazuju ponderisani doprinos više skupih ruta, bez izolovanog uzroka; optimizacija zahtijeva dokazanu redukciju rada na rutama, a ne promjenu praga ili profila koji skriva zahtjeve.
### 5.4 W2.11 revizija kataloga OJ: +0,52 upita, pa fuzija sa čitanjem sesije (2026-10-29)

`W2.11` (`ca75ac7`) je po zahtjevu dodao `SELECT OrganizationalUnitCatalogRevision` (PK lookup) da bi keš
kataloga OJ bio svjež i na instancama koje nisu obradile write — acceptance iz audita 05 traži da prvi
naredni zahtjev nakon reparenta vidi novi scope, **uključujući event-delivery fault**. Cijena je bila vidljiva
u kapiji: zadnji zeleni run [`45496189459`](https://github.com/mudzy992/help-desk-enterprise/actions/runs/45496189459)
(`6d8f33c`, W2.10) mjerio je **2,072** / 50.792 zahtjeva; prvi crveni
[`45507674274`](https://github.com/mudzy992/help-desk-enterprise/actions/runs/45507674274) (`ca75ac7`) **2,591**
/ 68.867, a [`45557049338`](https://github.com/mudzy992/help-desk-enterprise/actions/runs/45557049338)
(`4344b36`, W2.13) **2,592** / 69.243. Delta po rutama: `/tickets` 2,470 → 3,213; `/tickets/inbox` 2,008 →
2,975; `/search` 3,000 → 4,034; detalj tiketa ≈1,98 → 2,09; `/services` (8,00) i `/reports/dashboard/summary`
(1,08) nepromijenjeni jer ne čitaju keš kataloga. Kapija nije dirana.

`W2.11b` (`f7937fc`, [`345-w211b-ou-revision-request-fusion.md`](docs/backend/implementation/345-w211b-ou-revision-request-fusion.md))
uklanja cijenu bez popuštanja acceptance: revizija se čita u **istom** statementu koji
`SessionRevocationStore.check()` već izvršava na svakom autentifikovanom zahtjevu
(`UserSession ⋈ User` + scalar subquery), pa provjera ostaje po zahtjevu, bez TTL-a i bez novog kanala
invalidacije. Request scope nosi vrijednost do keša; worker/socket/legacy putanje zadržavaju `W2.11` fallback
(direktno čitanje). Prag 2,1 i cilj 2,0 ostaju nepromijenjeni — popravka je uklonjen rad, ne pomjeren prag.

Izmjereno nakon popravke, Perf smoke [`45605301271`](https://github.com/mudzy992/help-desk-enterprise/actions/runs/45605301271)
(`f7937fc`): **2,072** / 50.624 zahtjeva (p95 3, max 34), `/tickets` 2,472, `/tickets/inbox` 2,008,
`/search` 3,000, detalj ≈1,99, `/services` 8,003 — dakle natrag na vrijednosti zadnjeg zelenog runa
(`2,072` / 50.792), bez promjene praga. Kapija je zelena.

### 5.5 W1.13: rekalibracija DB query gate nakon kompletnog brojanja (2026-10-29)

Prethodni CI gate **2,1** (baseline 1,752 × 1,2; §5.2) i poređenja u §5.3–§5.4 koristili su `createInstrumentedPool` koji je omotao samo `pool.query`. Prisma `@prisma/adapter-pg` interactive transakcije koriste checked-out `PoolClient.query`, pa su njihovi SQL iskazi — uključujući transaction-control round-tripove — izostajali iz `db_queries_per_request`. W1.13 promijenio je brojač da omota svaki pool client jednom; real-PostgreSQL spec potvrđuje da obični upit broji 1, a `BEGIN` + dva `SELECT` + `COMMIT` broje 4.

Prvi CI smoke na novoj definiciji, run [49360750578](https://github.com/mudzy992/help-desk-enterprise/actions/runs/49360750578), izmjerio je **2,697** preko **51.466** seedanih aplikacijskih zahtjeva (p95 **8**, max **60**). Svih **12/12** k6 latency/HTTP pragova je prošlo; custom query-average gate je pao jer je i dalje bio na staroj 2,1 granici. Ovo je promjena mjerne pokrivenosti, ne promjena SQL workloada koju je W1.13 uveo.

**Odluka vlasnika (2026-10-29):** odobrena je rekalibracija na reprezentativnu mjeru sa kompletnim brojačem, ne filtriranje transaction-control iskaza. Po postojećem pravilu gate = izmjereni baseline × 1,2:

`2,697 × 1,2 = 3,2364` → zaokruženo **naviše** na `DB_QUERY_BUDGET=3.24`.

`DB_QUERY_TARGET=2.0` ostaje aspiracijski inženjerski cilj, ne blokirajuća gate granica. Workflow, default u query-budget koraku i ova tabela su ažurirani zajedno; k6 latency pragovi nisu mijenjani. Novi gate je potvrđen PR CI perf runom [49373117441](https://github.com/mudzy992/help-desk-enterprise/actions/runs/49373117441): **2,687 / 50.914** zahtjeva, p95 8, max 60, prema 3,24; svih 12 k6 pragova i query gate su prošli. Pre-merge CI [49373117541](https://github.com/mudzy992/help-desk-enterprise/actions/runs/49373117541) prošao je real PostgreSQL + Redis, backend, frontend, container, docs, CI gate i mapirani critical-flow E2E. PR #205 je merged na master kroz commit [`82eb882`](https://github.com/mudzy992/help-desk-enterprise/commit/82eb8826507c2aedde0c996c2404ac401a7f5fa1); post-merge CI [49379235469](https://github.com/mudzy992/help-desk-enterprise/actions/runs/49379235469) je prošao (mapped critical E2E passed, PG+Redis job skipped; pre-merge PG proof je passed). Stare vrijednosti i tvrdnje o 2,1 iz §5.2–§5.4 ostaju historijski tačne za tadašnji nepotpuni brojač, ali nisu direktno uporedive s W1.13 metrikom.

