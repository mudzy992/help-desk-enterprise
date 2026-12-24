# W9.7 — BA-health-07: stvarna Redis capability matrica

**Paket:** W9.7 — `BA-health-07` (P2)<br>
**Status (historijski pre-merge snapshot):** u trenutku pisanja ovog snapshot-a W9.7 je implementirano i lokalno provjereno protiv stvarnog Redis servera; PR CI još nije bio pokrenut, pa je nalaz tada ostao otvoren do zelenog CI integration joba<br>
**DB migracije:** nema

## Nalaz

Postojeći readiness provjerava Redis `PING`, ali to samo potvrđuje dostupnost komande. Ne dokazuje stvarni upis, TTL/expiry, izolaciju key-prefixa, BullMQ write/read/remove, application-channel Pub/Sub ni Socket.IO ACL i room-channel echo. Bez testova tih sposobnosti Redis može odgovarati na `PING`, a ipak ne podržavati operacije koje aplikacija zahtijeva.

## Promjena

- Dodat je `src/modules/health/redis-capability-matrix.integration.spec.ts` sa četiri stvarna Redis slučaja, registrovana u `scripts/run-isolated-integration.mjs` i obavezana runner harness testom.
- Key/value slučaj izvršava `SET EX`, provjerava `TTL`, `GET`, stvarni expiry i `DEL`. Isti relativni ključ se čita kroz odvojen Redis klijent sa UUID-scoped observer prefixom i mora ostati nevidljiv. Test teardown briše samo ključeve vlastitog prefiksa.
- BullMQ slučaj dodaje posao, čita ga nazad, dokazuje da ga isti queue/job ID ne vidi kroz drugi UUID-scoped queue prefix, uklanja posao i potvrđuje da više ne postoji. Oba queue prefixa su različita i UUID-scoped; `obliterate` i `close` čiste samo ta dva testna prostora.
- Pub/Sub slučaj se pretplaćuje na stvarni application integration-event kanal, objavljuje validan payload s jedinstvenim sintetičkim user ID-jem i provjerava subscriber acknowledgement, sadržaj poruke i cleanup pretplate/klijenata.
- Socket.IO slučaj koristi produkcijski `checkRealtimeAdapterSubscriptions` za potrebne `PSUBSCRIBE`/`SUBSCRIBE` ACL kanale, zatim stvarni Redis adapter health monitor mora vratiti `probe_ok` nakon publish/echo-a na njegovom room kanalu. Soba je nasumična i nije pridružena socketu; nema isporuke aplikacijskog događaja.
- CI kreira zasebnog Redis test korisnika iz repozitorijskog ACL ugovora `ops/redis-acl.line`, zamjenjujući identitet i lozinku. To nije kopija live produkcijskog ACL-a. ACL koji je operater dostavio koristi `~production:servicedesk:*` / `~bull:production:servicedesk:*` (i staging ekvivalente), `&*` i `+@all` uz deny-listu opasnih komandi. Taj live policy već dopušta sve komande/kanale potrebne ovoj matrici i širi je od repozitorijskog command/channel allowlista.
- Matrica sada pokreće svoje UUID-scoped ključeve pod `production:servicedesk:` i redove pod `bull:production:servicedesk:`; zato testni podaci koriste isti key/queue namespace oblik kao live produkcija. CI fixture i dalje namjerno provjerava uži command/channel ugovor iz `ops/redis-acl.line`, a ne da je live ACL identičan tom ugovoru.
- Nisu mijenjani live Redis ACL, readiness/controller/adapter produkcijski uslovi ni javni odgovor. Nema migracije.

## Dokaz

- `npm run build` (`nest build`) — prošao.
- `npm run test:integration-harness`: **33/33 passed**, uključujući eksplicitnu registraciju W9.7 suite-a i ACL fixture testove.
- `npm run audit:traceability`: **700/700**, plan/registar usklađeni; **488 zatvoreno / 212 otvoreno**. `npm run audit:traceability:test`: **24/24 passed**.
- `node --check scripts/configure-redis-capability-acl.mjs` i direktni ACL fixture testovi: **2/2 passed**.
- Ciljani ESLint za capability spec i oba fixture fajla: **prošao, bez upozorenja**.
- `npm run wiring:check`: **99 controllera / 642 rute**; health ruta/wiring nije mijenjan.
- Stvarni integration spec izvršen je protiv Redis **7.4.2** izgrađenog iz izvornog koda i ograničenog `health_capability_test` korisnika dobijenog iz `ops/redis-acl.line`: **1 suite / 4 testa passed** — key TTL/expiry/prefix isolation, BullMQ queue isolation, application Pub/Sub i Socket.IO ACL/echo. Redis testni server i podaci uklonjeni su nakon prolaza.
- `git diff --check` — prošao.
- Lokalni workspace nema Docker ni instalirani Redis binary; gore navedeni real-Redis rezultat je zato iz izolovanog, lokalno izgrađenog Redis servera, ne emulatora. GitHub PostgreSQL + Redis CI job za W9.7 diff još nije izvršen.

## CI status u trenutku pre-merge snapshota

CI integration job sada prije stvarnih integration suiteova postavlja disposable ACL korisnika iz `ops/redis-acl.line`, a matrix je u obaveznoj listi izolovanog runnera. Ovo lokalno potvrđuje izvršivost i ACL opseg na realnom Redis serveru, ali još nije dokaz da je W9.7 test prošao na GitHub Actions Redis service-u. Zbog ugovora paketa nalaz `BA-health-07` ostaje `otvoreno`; nakon push/PR CI-ja potrebno je zabilježiti stvarni PostgreSQL + Redis integration rezultat i tek onda zatvoriti audit/register status.

**Završni W9.7 closeout:** PR #240 CI [`51358424394`](https://github.com/mudzy992/help-desk-enterprise/actions/runs/51358424394), attempt 2, prošao je; disposable PostgreSQL + Redis job `158693766131`, E2E `158693764261`, CI gate `158701801829` i Perf `51358424613` su zeleni. PR #240 je mergean u `master` kao `b283a1b9962ec4dae32a2c133253f747ec9685dc`; post-merge CI `51367328023` je prošao, dok je post-merge PostgreSQL + Redis posao preskočen po change-scopeu. `BA-health-07` je zatvoren; nema potvrde produkcijskog deploymenta. Ovaj naknadni closeout dopunjava historijski pre-merge snapshot iznad.

**Sljedeći paket u trenutku W9.7 closeouta:** W9.8 — `BA-health-08` (P2), lifecycle readiness za startup/drain. W9.7 nema promjene produkcijskog readiness ponašanja.
