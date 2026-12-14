# Uputstvo — tri verifikacije koje radi korisnik

Za koga: operater koji radi na **Windowsu (Git Bash / MINGW64)** ili direktno na
**Linux serveru gdje je podignut Coolify** (preporučeno za A i C — nema tunela,
nema CRLF problema).

Pravilo prijave greške: pošalji **tačnu komandu i kompletan ispis** (copy/paste),
ne opis.

| # | Šta | Komanda | Treba |
|---|---|---|---|
| A | WS cross-instance dokaz | `node ops/ws-cross-instance-check.mjs` | Redis |
| B | E2E paket | `cd e2e && npm test` | `e2e/.env` s `DATABASE_URL` |
| C | k6 staging + brojke | `k6 run -e REPORT_LABEL=staging-<datum> perf/full.js` pa `ops/collect-staging-numbers.sh` | k6, API log |

Priprema (jednom): `git pull`, zatim `cd backend && npm ci` i `cd ../frontend && npm ci`
(skripta A učitava `ioredis`/`socket.io` iz tih paketa).

---

## A — WS cross-instance (Redis)

### A0. Najjeftiniji dokaz — bez tunela
Na Coolify serveru pročitaj log API-ja:

```bash
docker logs <api-kontejner> 2>&1 | grep -E 'ws_adapter_redis_(ok|state|acl_denied|command_|error)'
```

- `ws_adapter_redis_ok=1 ws_adapter_redis_state=healthy` → runtime probe potvrdila stvarni room-channel publish/subscription tok.
- `ws_adapter_redis_state=starting/degraded` ili readiness `checks.websocketAdapter=fail` → adapter još nije dokazan ili je command/connection kvar; vidi `ops/runbook/redis-down.md`.
- `ws_adapter_redis_acl_denied channel=...` / `fallback=in_memory` → boot ACL deny; cross-instance nije zdravo, popravi ACL pa rolling restartaj tu instancu.

### A1. Varijanta 1 (preporuka) — pokreni na serveru, bez tunela
**Potvrđeno 2026-09-24:** Coolify dodaje sufiks imenu kontejnera
(`redis-core-j4yv1noel7cxdmghjcwhfymh-090809466522`) i Redis je objavljen na hostu
(`0.0.0.0:6379`). Zato je dovoljno:

```bash
REDIS_URL='redis://servicedesk:<lozinka>@127.0.0.1:6379' node ops/ws-cross-instance-check.mjs
```

Lozinku sa `!` drži u jednostrukim navodnicima (u dvostrukim bash radi history expansion).
IP kontejnera (ispod) je samo fallback — mijenja se pri svakom redeployu.

```bash
docker ps --format '{{.Names}} | {{.Ports}}' | grep -i redis
docker inspect redis-core --format '{{range .NetworkSettings.Networks}}{{.IPAddress}} {{end}}'
REDIS_URL='redis://servicedesk:<lozinka>@<IP>:6379' node ops/ws-cross-instance-check.mjs --preflight
REDIS_URL='redis://servicedesk:<lozinka>@<IP>:6379' node ops/ws-cross-instance-check.mjs
```

### A2. Varijanta 2 — SSH tunel s Windowsa
**Poznata zamka:** `-L 6380:redis-core:6379` NE radi ako je `redis-core` Docker
mrežno ime — host ga ne razrješava. `netstat` tada pokazuje `LISTENING` (SSH
prihvata lokalno), ali svaka veza pukne → ioredis javlja
`ECONNRESET` + `MaxRetriesPerRequestError`.

Dijagnoza — pokreni tunel s `-v` i pogledaj prozor tunela pri pokušaju:

```bash
ssh -v -N -p 2222 -L 6380:redis-core:6379 administrator@sql.ba101.top
# traži: channel N: open failed: connect failed: <razlog>
```

Rješenje — cilj tunela mora biti nešto što **host** vidi:

```bash
# a) objavljeni host port — POTVRĐENO RADI:
ssh -N -p 2222 -L 6380:127.0.0.1:6379 administrator@sql.ba101.top
# a2) IP kontejnera (iz A1, docker inspect; mijenja se pri redeployu):
ssh -N -p 2222 -L 6380:<IP-kontejnera>:6379 administrator@sql.ba101.top
# b) ili objavljeni host port (docker port redis-core → npr. 127.0.0.1:6379):
ssh -N -p 2222 -L 6380:127.0.0.1:<host-port> administrator@sql.ba101.top
```

U drugom Git Bash prozoru:

```bash
REDIS_URL='redis://servicedesk:<lozinka>@127.0.0.1:6380' node ops/ws-cross-instance-check.mjs --preflight
REDIS_URL='redis://servicedesk:<lozinka>@127.0.0.1:6380' node ops/ws-cross-instance-check.mjs
```

Napomena: IP kontejnera se mijenja pri redeployu — tunel treba ponovo podesiti.

### A3. Izlazni kodovi
`0` dokazano · `1` adapter nije prenio · `2` Redis nedostupan / ACL · `3` greška harnessa.

### A4. `NOPERM` → ACL (aditivno)
`PSUBSCRIBE` traži **literalno** poklapanje patterna:

```
ACL SETUSER servicedesk '&socket.io#/#*'
ACL SAVE
```

Ne koristiti `resetchannels`, ne dirati `maxmemory-policy` (ostaje `volatile-lru`).
`WRONGPASS` = pogrešna lozinka/korisnik u `REDIS_URL`.

---

## B — E2E paket

```bash
cd e2e
cp .env.example .env      # pa upiši BASE_URL, naloge i DATABASE_URL
npm ci
npx playwright install chromium
npm test
```

`DATABASE_URL` mora biti dostupan s mašine gdje se test vrti (na Windowsu opet
tunel prema IP-u/portu Postgres kontejnera — ista zamka kao A2). Detalji u
`e2e/README.md`. Pri grešci pošalji ispis `npm test` i `playwright-report/`
(ili bar prvi neuspjeli test sa stack traceom).

---

## C — k6 staging run + brojke

### C0. Nalaz prvog pokušaja i popravka (2026-09-24)

Prvi run (100k, `open_ratio=0.9`, sve u 1 OU / 1 grupu) je pao već na 20 VU:
pool (40) iscrpljen COUNT/groupBy upitima nad cijelim vidljivim skupom → 500.
Popravka (ovaj commit):

| Mjesto | Prije | Poslije |
|---|---|---|
| Dashboard summary | 8 paralelnih COUNT/groupBy | 1 `GROUP BY status,priority,assignedUserId` + 3 uska COUNT-a; single-flight po korisniku uz postojeći Redis keš 15 s |
| SLA summary | bez single-flighta | single-flight po korisniku |
| Sidebar `/tickets/counts` | svaki poziv 1 groupBy + 3 COUNT | single-flight + keš `TICKET_COUNTS_CACHE_TTL_MS` (default 5000; 0 = isključeno) |
| Lista / inbox total | puni `COUNT(*)` | `COUNT` nad `LIMIT 10001`; iznad toga `totalIsCapped: true`, UI „10 000+" |
| Iscrpljen pool / statement timeout | 500 `INTERNAL_ERROR` | 503 `DATABASE_BUSY` + `Retry-After: 2` |

Namjerno nije urađeno: parcijalni indeks za SLA breach (Prisma ga ne izražava u
šemi → drift u `migrate dev`); uz realan seed nije potreban.

Redoslijed ponovnog mjerenja:

```bash
# 1) redeploy API-ja s ovim commitom (DB_QUERY_METRICS=true ostaje)
# 2) ponovni seed — GLAVNI profil (10 % otvorenih, sve OU/grupe):
psql "$DATABASE_URL" -v seed_count=100000 -f ops/sql/seed-large-dataset.sql
#    kontrola na kraju: units_used / groups_used > 1 ako staging ima više OU/grupa
# 3) k6 20 VU (dim test), pa 800 VU — kao u C ispod
# 4) OPCIONO stres (najgori slučaj, odvojeno prijaviti, nije kapija):
psql "$DATABASE_URL" -v seed_count=100000 -v open_ratio=0.9 -v single_scope=1 -f ops/sql/seed-large-dataset.sql
```

U stres profilu su 503 odgovori pod zasićenjem prihvatljivi (kontrolisano
odbijanje); 500 nisu.


1. Seed (jednom, na stagingu): `ops/sql/seed-large-dataset.sql` (vidi `ops/staging-checklist.md`).
2. Run:

```bash
k6 run -e BASE_URL=https://<staging> -e REPORT_LABEL=staging-2026-09-30 perf/full.js
```

   Rezultat: `perf/results/staging-2026-09-30.{json,md}`.
3. API log iz istog vremenskog prozora (na Coolify serveru):

```bash
docker logs --since 30m <api-kontejner> > api.log 2>&1
```

4. Brojke jednom komandom:

```bash
ops/collect-staging-numbers.sh perf/results/staging-2026-09-30.json api.log
```

   Ispisuje SLO tabelu (`perf/import-results.mjs`) i `db_queries_per_request`
   (ista pravila kao CI kapija: ANSI strip, bootstrap `/install*`, `/health`,
   `/auth/{login,logout,refresh}` izuzet). Izlaz `0` = sve u budžetu, `1` = nešto
   pada, `2` = ulaz ne valja. Kapija/cilj: `DB_QUERY_BUDGET` (3.24, W1.13 complete-counter baseline) / `DB_QUERY_TARGET` (2.0).
   Provjera same skripte: `ops/collect-staging-numbers.sh --self-test` → `7/7`.

5. Pošalji cijeli ispis iz koraka 4 — ide u `PERF_BUDGETS.md` §1.

### Windows napomene
- Ako `bash` javi `$'\r': command not found`, fajl je dobio CRLF: `rm ops/collect-staging-numbers.sh && git checkout -- ops/collect-staging-numbers.sh`
  (`.gitattributes` forsira LF za `*.sh` i `*.patch`).
- `api.log` preuzet s Windowsa je u redu — skripta čisti ANSI i `\r`.

---

## Čišćenje nakon B/C

E2E full CI ostavlja sve redove čiji naziv, slug ili ključ počinje sa `e2e`/`E2E` (tiketi, servisi, grupe, jedinice, imovina, problemi, promjene, najave, članci, kalendari, …). C ostavlja `[staging-seed]` tikete. Korisnici, role i sigurnosne postavke se ne brišu.
Na serveru, iz korijena repozitorija:

```bash
ops/cleanup-e2e-data.sh --db servicedesk-dev --user admin -W   # proba: samo broji (ROLLBACK)
ops/cleanup-e2e-data.sh --apply         # briše E2E tragove (ne korisnike, role, postavke)
ops/cleanup-e2e-data.sh --apply --seed  # + staging seed (tek NAKON k6 mjerenja)
```

### Nakon C (2026-09-25) — tačan redoslijed

```bash
cd ~/Documents/GitHub/help-desk-enterprise && git pull
# 1) proba — samo broji, ništa ne briše (ROLLBACK):
ops/cleanup-e2e-data.sh --db servicedesk-dev --user admin -W --seed
# 2) stvarno brisanje (E2E tragovi + [staging-seed] tiketi; korisnici ostaju):
ops/cleanup-e2e-data.sh --db servicedesk-dev --user admin -W --apply --seed
# 3) kontrola — oba broja moraju biti 0:
docker exec hgpchekxb6dutalsyctu42al psql -U admin -d servicedesk-dev -Atc \
  "select count(*) from \"Ticket\" where title like '[staging-seed]%'; select count(*) from \"Notification\" n where n.\"ticketId\" is null and n.type='ticket.sla';"
# 4) Coolify → API env: DB_QUERY_METRICS=false → redeploy
# 5) lokalni artefakti (opciono): rm -f api-*.log
```

Ako druga kontrola nije 0: to su SLA notifikacije čiji je tiket već obrisan
(`ticketId` → NULL, onDelete SetNull). Brišu se ovako:
`DELETE FROM "Notification" WHERE "ticketId" IS NULL AND type = 'ticket.sla';`

Korisnici, role, sigurnosne postavke, audit log, verzije konfiguracije i IntegrationJob se ne brišu (detalji u
zaglavlju `ops/sql/cleanup-e2e-data.sql`). Kontejner se pronalazi automatski; inače
`PG_CONTAINER=<ime> ops/cleanup-e2e-data.sh`.
