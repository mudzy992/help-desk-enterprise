# Runbook: Redis je pao (ili je odsječen)

Faza 4.2, plan §4.2. API i worker su projektovani da ostanu procesno živi bez
Redisa; to **ne** znači da je realtime cluster funkcionalan. WebSocket adapter
prijavljuje degradaciju u logu i readinessu, jer lokalni in-memory fallback ne
može zamijeniti cross-instance emit. Ovaj runbook razdvaja dependency kvar od
pada procesa.

## Simptom

- API odgovara, ali: keševi promašuju (P95 raste), worker heartbeat je „unknown" (Redis je pao)
  ili „stale" (worker ne piše) na admin kartici reda, DLQ/retention se ne čiste, periodični poslovi (arhiva,
  waiting-for-user, KB podsjetnici) se ne izvršavaju.
- U logu: `ws_adapter_redis_ok=0 ws_adapter_redis_state=degraded`,
  `ws_adapter_redis_command_denied/failed`, `ws_adapter_redis_error`,
  `*_schedule_failed`, `authz_*_invalidation_skipped` ili `Failed to write worker heartbeat`.
  `GET /health/ready` vraća 503 uz `checks.websocketAdapter: "fail"`.
- **ACL, ne pad Redisa**: traži `ws_adapter_redis_acl_denied channel=socket.io#/#*`,
  `ws_adapter_redis_command_denied command=psubscribe …` ili `NOPERM`. Kod boot-time
  deny-ja gateway ne instalira Redis adapter i koristi samo lokalni in-memory; readiness
  ostaje 503 i cross-instance emit se ne smatra ispravnim. Popravi ACL pa uradi rolling
  restart instanci koje su već u boot fallbacku.
  - **Pravilo poklapanja (ovdje se ljudi najčešće prevare):** `PUBLISH`/`SUBSCRIBE` se
    poklapaju s globom, a **`PSUBSCRIBE` traži literalno poklapanje** — `&socket.io#*`
    **ne** dozvoljava `PSUBSCRIBE socket.io#/#*`. U ACL-u mora stajati i
    `&socket.io#/#*` (adapter), uz `&socket.io-request#*`/`&socket.io-response#*`
    (request/response kanali) i `&tickets:realtime-bridge` (F4 most).
  - Kanali se **ne** prefiksiraju `REDIS_KEY_PREFIX`-om, pa `&servicedesk:*` ovdje ne
    pomaže: adapter je `socket.io…`, bez prefiksa.

## Šta se dešava po komponenti (fail-open grane)

| Komponenta | Bez Redisa | Posljedica |
|---|---|---|
| WS adapter (BA-05) | Ako je Redis adapter već instaliran, ostaje aktivan i ioredis reconnectuje; runtime ne prebacuje sobe u in-memory. Boot-time ACL deny/missing config može pokrenuti lokalni fallback. | Efektivno stanje je `degraded`, `checks.websocketAdapter=fail` i readiness vraća 503; cross-instance emit može biti izgubljen dok Redis nije zdrav. Boot fallback traži rolling restart nakon ACL popravke. |
| Authz keš (F2.2) | čitanje iz baze | tačno, ali +1 upit po zahtjevu (P95 raste) |
| Dashboard/SLA summary keš (F2.4) | ponovni izračun | tačno, skuplje |
| Unread count keš (F2.3) | `count(*)` po zahtjevu | tačno, skuplje |
| BullMQ rasporedi (F2.1, F2.3, F4.1) | registracija padne uz `*_schedule_failed` | **poslovi se ne pokreću dok se Redis ne vrati** |
| Worker heartbeat | ne piše se, a ne može se ni pročitati | kartica prikazuje workera kao **„unknown"** (ne „stale"); ukupno stanje je „down" zbog Redis komponente. Alarm `worker.down` se **ne** otvara: watchdog kanarincem ne može potvrditi da Redis vraća upisano, pa izostanak ključa nije dokaz ([ALERTS.md#worker-down](ALERTS.md#worker-down)) |
| Propagacija postavki (W3.25) | `settings.updated` ne stiže na druge instance; svaka instanca padne na TTL svog keša (5 s) | **sigurnosno-kritične postavke** (read-only režim, auth mode, CAPTCHA, install marker) čitaju se svježe u **svakom zahtjevu**, pa se nova politika primjenjuje na prvom narednom zahtjevu i bez brokera. Ostale postavke (branding, prefiksi, šabloni) kasne najviše do TTL-a. Publikovanje je best-effort i nikad ne obara snimanje; pretplata se retry-ja svakih 30 s |
| Budžet pretrage (`GET /search`, W7.59) | brojači padaju na **per-instance** in-memory store | budžet se **i dalje primjenjuje** (nije fail-open), ali važi po replici: efektivni limit je broj replika × `SEARCH_RATE_LIMIT_ACTOR_PER_WINDOW`. Ako i lokalni brojač padne, endpoint vraća `503 SEARCH_RATE_LIMIT_UNAVAILABLE` (fail-closed), nikad neograničen pristup. Break-glass: `SEARCH_RATE_LIMIT_ENABLED=false` + restart |
| Globalni HTTP inbound limit (W1.16/W9.9, BA-xcut-22/BA-health-09) | Redis circuit-breaker prebacuje svaki API proces na dvije bounded local mape: do 10.000 opštih i 2.000 health identiteta; svaki ima overflow bucket | opšti limit **3.000 / IP / 60 s** i zasebni health limit **300 / IP / 60 s** i dalje važe po instanci, ne globalno. Health poziv troši oba; overflow može konzervativno dati 429 i drugim novim IP-ovima. Svaki prelaz loguje `global_http_rate_limit_store=degraded fallback=process_local shared_budget=false`; oporavak loguje `...=recovered`. Redis readiness i dalje ostaje 503, pa proxy može prestati rutirati na instancu iako njen lokalni middleware može odgovoriti. Vidi [rate-limits.md §7](../../docs/ops/rate-limits.md#7-globalni-inbound-http-limit-w116-ba-xcut-22). Break-glass: `GLOBAL_HTTP_RATE_LIMIT_ENABLED=false` + restart, samo uz incident odobrenje |

## W1.16 procedura — globalni limiter je degraded

1. U API log agregatoru traži `global_http_rate_limit_store=degraded`; zabilježi instancu i `reason` vrijednost. Poruka namjerno ne sadrži IP. Potvrdi da Redis readiness vraća 503 i da li load balancer još šalje zahtjeve na tu instancu.
2. Provjeri transport iz API mreže koristeći isti host/port i TLS CA opcije kao servis, npr. `REDISCLI_AUTH="$REDIS_PASSWORD" redis-cli -h "$REDIS_HOST" -p "${REDIS_PORT:-6379}" --user "$REDIS_USERNAME" --no-auth-warning ping` (production TLS-u dodaj `--tls --cacert "$REDIS_CA_CERT_PATH" --sni "$REDIS_SERVERNAME"`). Za `NOPERM`, neka Redis administrator pregleda `ACL GETUSER servicedesk`; `REDIS_KEY_PREFIX` mora ostati `production:servicedesk:` (ili odgovarajući deployment namespace), a key glob mora pokrivati `~*servicedesk:*`. Ne uklanjaj prefiks kao workaround i ne loguj/paste-aj IP ili tajnu u ticket.
3. Popravi Redis/mrežu/ACL. Fallback je bounded i namjerno per-instance; ne povećavaj limite i ne restartuj sve API instance samo zato što je Redis privremeno nedostupan. Circuit breaker preskače Redis 5 s nakon greške; prvi naredni zahtjev poslije tog intervala radi probe.
4. Ako je limiter bio degraded, potvrdi `global_http_rate_limit_store=recovered backend=redis shared_budget=true scope=ip` na svakoj API instanci. Nakon oporavka shared budget koristi Redis stanje; fallback brojači se ne spajaju retroaktivno. Zabilježi vremenski prozor degradacije i operativnu procjenu saobraćaja.
5. Samo uz incident odobrenje i ako nastavak prometa to zahtijeva: privremeno postavi `GLOBAL_HTTP_RATE_LIMIT_ENABLED=false` i restartuj API. Po oporavku vrati `true`, restartuj API i potvrdi `GET /health/ready` = 200 te da se nakon prvih zahtjeva ne pojavljuje `degraded`. Ova mjera uklanja globalni inbound limit i ne smije ostati uključena.

## Šta je izmjereno (W1.11, `BA-xcut-15`)

Postavke klijenta više nisu ioredis defaulti — i to je izmjereno, ne pretpostavljeno:

| | ioredis default | politika (W1.11) |
|---|---|---|
| `GET` na palom Redisu | odbijen nakon **10 538 ms** | **256 ms** |
| `maxRetriesPerRequest` | 20 | 1 |
| `commandTimeout` | — | 1 500 ms (zaledje za zaglavljenu TCP vezu) |
| reconnect | default backoff | 250 ms × 2^n, granica **5 s**, nikad `null` |
| `enableOfflineQueue` | `true` | **`true`** (isključen bi odbio prvu komandu zdravog procesa) |
| BullMQ | `maxRetriesPerRequest: null` | isto (worker usred posla čeka Redis) |

Ako u logu vidiš `authz_cache_unavailable fallback=database`, to je fail-open grana koja se izvršila — prije je trebalo ~10 s da do nje dođe. Ako vidiš `principal_context_cache=redis_circuit_open`, Redis je već poznat kao nedostupan i keš se preskače bez poziva; u `GET /health/ready` to izlazi kao `checks.redis: "fail"` (fatalno, 503), ne kao „keš je spor".

Provjeri politiku na živoj instanci:

```bash
redis-cli -h "$REDIS_HOST" -p "$REDIS_PORT" ping
node -e "const R=require('ioredis');const c=new R({host:'127.0.0.1',port:6379,lazyConnect:true});console.log(c.options.maxRetriesPerRequest, c.options.retryStrategy && 'policy')"
```

## Dijagnostika

```bash
redis-cli -h "$REDIS_HOST" -p "$REDIS_PORT" ping          # PONG ili timeout
redis-cli -h "$REDIS_HOST" --user "$REDIS_USERNAME" -a "$REDIS_PASSWORD" ping
grep -E 'ws_adapter_redis_(ok|state|command_|error|probe)|schedule_failed|fallback=in_memory|heartbeat' api.log worker.log | tail -40
curl -sS -i https://<api>/health/ready
redis-cli --user "$REDIS_USERNAME" -a "$REDIS_PASSWORD" info clients
redis-cli llen 'bull:servicedesk:integration-jobs:wait'    # da li red stoji
```
Provjeri i ACL (`ops/redis-acl.line`), `REDIS_KEY_PREFIX`/`QUEUE_PREFIX` i da nije
riječ o mreži/LB-u između API-ja i Redisa.

```bash
redis-cli -a "$REDIS_PASSWORD" ACL GETUSER "$REDIS_USERNAME" | grep -A1 channels
#   očekivano: &servicedesk:* &bull:servicedesk:* &integration-queue:*
#              &tickets:realtime-bridge &socket.io#* &socket.io#/#*
#              &socket.io-request#* &socket.io-response#*
redis-cli --user "$REDIS_USERNAME" -a "$REDIS_PASSWORD" --no-auth-warning \
  psubscribe 'socket.io#/#*'          # NOPERM = ACL, ne mreža; odmah Ctrl-C
redis-cli --user "$REDIS_USERNAME" -a "$REDIS_PASSWORD" --no-auth-warning \
  subscribe 'socket.io-request#/#'    # glob poklapanje; prazno = čeka poruke
```

> Boot ACL probe i command guards ostaju crash protection, ali nisu green signal.
> Nakon instalacije, `ws-redis-adapter.ts` provjerava stvarni `PSUBSCRIBE`/`SUBSCRIBE`
> na adapter subscriberu i `PUBLISH` round-trip na random nejoinovanu sobu. Svaki command
> reject/connection error postavlja readiness na fail; probe se ponavlja svakih 15 s i
> tek uspješan round-trip vraća `ws_adapter_redis_ok=1`. Runtime adapter se ne prebacuje
> na in-memory, jer bi to napravilo lokalne room-univerzume. Uptime Kuma/Coolify mora
> alarmirati na readiness 503; tokom incidenta postojeći realtime eventi nisu durable i
> klijent se može morati osvježiti preko REST-a.

## Ublažavanje

1. **Ne restartuj API** — on radi; restart ti ne pomaže, a obara WS sesije.
2. Vrati Redis (failover na repliku, podigni instancu, otvori mrežu).
3. **Restartuj worker** nakon što Redis vrati: rasporedi su idempotentni po
   `scheduler id` (`upsertJobScheduler` u worker boot-u), pa restart samo ponovo
   registruje iste rasporede — nema duplih izvršenja.
4. Pusti keševe da se sami napune (authz TTL 60 s, summary 15 s). Ako je potrebno
   ranije: restart nije potreban, prvi zahtjev puni keš.
5. Ako Redis ne može brzo da se vrati, **ne pokreći poslove ručno po instancama** —
   dupli trigger je bezopasan samo za idempotentne poslove (svi su, dokazano u
   `perf/results/after-f4-*.md`), ali raspored ostaje jedan izvor istine.

## Izlazak iz incidenta

- `redis-cli ping` → `PONG`, svaka instanca bilježi `ws_adapter_redis_ok=1 ws_adapter_redis_state=healthy`, a `GET /health/ready` vraća 200 sa `checks.websocketAdapter: "ok"`,
- u logu nema novih `*_schedule_failed` i vidi se prvi uspješan `job=… job_processed=…`,
- keš-evi pune (P95 se vraća na baseline unutar 2 minuta),
- `git status` „nije izgubljeno ništa": svi poslovi su due-based, pa prvi ciklus nakon
  povratka nadoknađuje propušteno (npr. arhiva uzima sve što je `closedAt <= cutoff`).
