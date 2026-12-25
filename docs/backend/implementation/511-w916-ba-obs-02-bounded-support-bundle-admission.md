# W9.16 — `BA-obs-02` (P1): bounded support-bundle admission

**Datum:** 2026-10-29<br>
**Stanje:** implementacija i final-head acceptance gateovi su prošli na PR #252 headu `187577de2341fd009df33952dbf1d026764296f3`; PR je još otvoren, pa je `BA-obs-02` i dalje **otvoren** do review/merge closeouta. Ovo je acceptance checkpoint, ne merged closeout.<br>
**Opseg:** samo `BA-obs-02` — deployment admission/concurrency, frequency, byte size i deadline za postojeći support-bundle export. `BA-obs-03`–`BA-obs-18` i audit 40 §18 ostaju otvoreni.

## Faza 0 i granica paketa

Faza 0 je ponovljena nakon mergea docs-only PR #251; odluka i baseline dokaz su u [historiji §2.9](../EXECUTION-PLAN-HISTORY.md#29-faza-0--baseline-prije-w916-ba-obs-02). Implementacija ne nasljeđuje PR #251 CI/Perf kao W9.16 acceptance.

W9.15 (`BA-obs-01`) uklonio je in-memory ZIP `Buffer`, uveo streaming u privatni privremeni fajl i dodao page-bounded čitanje. Nije dokazao production RSS, CPU budžet, filesystem/tmp-volume kapacitet niti concurrency/rate/size/time ograničenja. Ovaj paket dodaje aplikacijske admission i byte/time granice, ali **ne** uspostavlja infrastructure disk quota, production RSS mjerenje ili sweep privremenih direktorija nakon naglog pada procesa. `tmpdir` ostaje deployment filesystem zavisnost.

## Implementacija

### Deployment admission i učestalost

- Redis `SET NX PX` lease dopušta jedan aktivan support-bundle export/download po deployment Redis namespaceu. Nasumični token ograničava heartbeat i release na vlasnika leasea; heartbeat je svakih 30 s, lease TTL 180 s i TTL je recovery put nakon process crasha.
- Concurrency lease se uzima prije configuration/settings lookup-a da paralelni zahtjevi ne bi pokrenuli fan-out čitanja. Feature flag se provjerava pod leaseom, a frequency quota se troši samo ako je export omogućen — ali i dalje prije recent-log flush-a, settings snapshot čitanja, transakcije, ZIP-a i success audita.
- Lua limiter primjenjuje deployment-wide cooldown od 60 s i jedan uspješan export po HMAC-identitetu administratora u poravnanom 15-minutnom prozoru. Actor identitet se računa kao HMAC-SHA256 sa purpose-specific domenom i postojećim shared `GLOBAL_HTTP_RATE_LIMIT_KEY_SECRET`; sirovi user ID se ne šalje u Redis.
- Actor hash ima najviše 10.000 individualnih polja i jedno overflow polje; odbijeni pokušaji ne dodaju ni field ni counter. Prozor ima TTL sa dvosekundnom expiry-grace vrijednošću. Redis/secret kvar je fail-closed.

### Veličina, trajanje i prekid

- Najviše **64 MiB po source dijelu**, **96 MiB zbirno za manifest i sve nekompresovane source streamove**, te **64 MiB finalnog ZIP streama**.
- Byte limiti se provjeravaju inkrementalno uz stream backpressure, prije nastavka arhiviranja. Privremeni fajl ostaje u privatnom `mkdtemp` direktoriju, mode `0600`; size/error/abort putanje čekaju završetak stream pipeline cleanup-a i uklanjaju artefakt.
- Monotoni `performance.now()` deadline od **120 s** pokriva cijeli zahtjev i transfer. Preostalo vrijeme ograničava PostgreSQL transakciju; timeout, client disconnect i gubitak Redis leasea propagiraju abort do source streamova, ZIP-a i response streama.
- Lease ostaje aktivan kroz HTTP dostavu i oslobađa se na završetku/grešci/prekidu. Gubitak vlasničkog tokena ili greška heartbeat-a prekida export umjesto da nastavi bez concurrency kontrole.

### HTTP ugovor

Greške su neutralne i ne otkrivaju Redis detalje: paralelni export ili admission outage → `503`; frequency ograničenje → `429` uz `Retry-After`; byte limit → `413`; deadline → `504`. Error odgovor zadržava `Cache-Control: no-store`; busy/rate-limit odgovor šalje izračunati `Retry-After`.

Policy je trenutno verzionisan u `backend/src/modules/observability/support-bundle.limits.ts`, kao kodni hard limit, ne deployment-configurable knob. Redis ključevi koriste postojeći Redis deployment prefix.

## Regresijski dokaz do ovog checkpointa

- Unit testovi pokrivaju HMAC identitet, Lua limiter poziv, rate denial, fail-closed key/Redis grešku, Redis lease ownership, heartbeat gubitak, paralelni admission rejection i release poslije rate deniala.
- Archive testovi prekidaju per-part, aggregate source i final ZIP byte limite, te potvrđuju da se privremeni root isprazni i nakon size rejectiona i nakon client-disconnect aborta.
- Service testovi provjeravaju admission prije skupljeg rada, timeout u pre-archive dependencyju i builderu, cleanup/release kad success audit pređe deadline, te audit-failure cleanup.
- Controller test provjerava neutralni `429`, `Retry-After` i `no-store`; existing disconnect/stream lifecycle testovi ostaju aktivni.
- Stvarni Redis spec je registrovan u izolovanom integration runneru. Dva Redis klijenta takmiče se paralelnim `acquire` pozivima; drugi scenario provjerava deployment cooldown, actor window i 100 paralelnih overflow pokušaja bez rasta hash cardinalityja.

Lokalni fokusirani observability run sa stvarnim Redisom 7.4.2 (jedan server, dva odvojena Redis klijenta) prolazi **8 suiteova / 31 test**; W9.16 cross-replica lease, deployment cooldown, actor-window i overflow-cardinality testovi prolaze **2/2**. Samo PostgreSQL-backed large-synthetic integration suite (1 test) ostaje preskočena lokalno jer nema `DATABASE_URL`/PostgreSQL; to je W9.15 integration dokaz, ne W9.16 scope. `npm run test:integration-harness` prolazi **36/36**, uključujući W9.16 registration guard. Dodatno: `npm run build` i `npm run lint` prolaze; `wiring:check` potvrđuje 99 controllera / 642 ruta, wiring harness je **18/18**, pet module-wiring Jest suiteova provjerenih odvojeno daju **14/14** testova; traceability je **700/700** uz **24/24** checker testa; Docs guard/tests su 32 stranice, 8 prijevoda, 10 provjera i **9/9**; `git diff --check` je prošao. PR #252 final-head CI [run 51834282845](https://github.com/mudzy992/help-desk-enterprise/actions/runs/51834282845) je **success** na SHA-u `187577de2341fd009df33952dbf1d026764296f3`: backend build/test `160250159442`, PostgreSQL + Redis integration `160250159471` (**32m56s**), container/supply-chain `160250159511`, frontend `160250159344`, Docs guard `160250159331` i CI gate `160262834929` prošli su. Perf/k6 [run 51834282756](https://github.com/mudzy992/help-desk-enterprise/actions/runs/51834282756) je **success** (**8m03s**). E2E critical flows/install wizard i nezavisni inventory poslovi bili su `skipped`, ne passed i ne dio ovog acceptancea. GitHub log download je vratio EOF, pa W9.16 CI test-line nije zasebno izvučen; registration guard i cijeli real-Redis CI integration job su zeleni, a lokalni test potvrđuje specifičan rezultat **2/2**.

## Status nakon final-head acceptancea

1. Lokalni stvarni Redis cross-replica acceptance **2/2** i svi fokusirani observability testovi su zeleni; timeout/cancellation, lease fencing i resource cleanup pokriveni su testovima na finalnom kodnom SHA-u.
2. PR #252 final-head CI + stvarni PostgreSQL/Redis integration i Perf/k6 su **success** na `187577de2341fd009df33952dbf1d026764296f3`; run ID-evi i scope-aware `skipped` poslovi su zabilježeni iznad. Baseline runovi se ne računaju kao W9.16 evidence.
3. PR #252 ostaje otvoren za review/merge. Finding registry ostaje `otvoreno` do project closeouta nakon mergea; ne tvrdi se produkcijski deployment.
4. W9.15 (`BA-obs-01`) granica ostaje nepromijenjena. `BA-obs-03`–`BA-obs-18` i Audit 40 §18 ostaju van scopea i otvoreni.
