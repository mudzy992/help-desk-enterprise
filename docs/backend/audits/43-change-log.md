# Backend audit 43 — `change-log`

**Status:** audit završen  
**Datum:** 2026-10-23  
**Rizik modula:** srednji  
**Baseline ocjena:** **3,57/10**  
**Nalazi:** 5 P1, 10 P2, 5 P3

## 1. Executive summary

`change-log` je shared mutation-history utility koji koristi više od 50 produkcijskih write tokova u tickets, SLA, routing, settings, knowledge i povezanim domenama. Modul kanonizira JSON, izračunava path-level diff, upisuje `ChangeLog` red, validira razlog kroz opcionalni helper i pruža nepageinirani list helper. Nema vlastiti Nest modul/controller; authorization, transaction, redaction i API mapping ostavlja callerima.

Baseline je **3,57/10**. Determinističko sortiranje i jednostavan transactional-client shape olakšavaju reuse, a pojedini potrošači — naročito tickets — imaju dodatnu redakciju i upisuju change log u istoj Prisma transakciji. Međutim centralni dokaz promjene nije semantički pouzdan niti sigurnosno zatvoren.

Najkritičnije, diff ne razlikuje “path ne postoji” od `null`, jer missing stranu predstavlja kao `null`. Promjena missing → null ili null → missing potpuno nestaje. Prazni objekti i nizovi nemaju leaf path, pa `{}` ↔ `[]`, dodavanje/brisanje prazne strukture i dio replace operacija takođe mogu dati prazan ili netačan diff. Path format sa tačkom ne escapeuje ključeve, pa literal key `a.b` kolidira sa nested `a.b`.

`recordChangeLog()` ne poziva `requireChangeReason`, ne validira action/entity/resource korespondenciju i prihvata arbitrary JSON. `entityType/entityId` u DB redu može se razlikovati od `diff.resourceType/resourceId`; action može biti semantički pogrešan, a blank reason prolazi ako caller zaboravi helper. Centralni API zato ne garantuje vlastite deklarisane invariante.

Redakcija nije centralna. Utility trajno čuva kompletne `before`, `after` i `changes`; ticket caller ima posebnu safe-logging/redaction logiku, ali ostalih 50+ tokova zavise od ručne discipline. Nova tajna, token, certifikat, webhook URL, PII ili confidential field vrijednost automatski završava u changelogu ako caller napravi snapshot. Ne postoji registry/schema-driven denylist niti automated repository-wide “no secret value” dokaz.

Transakcijska atomarnost takođe nije dio API-ja: type dopušta i root `PrismaService` i transaction-like delegate. Neki calleri koriste transakciju, ali centralna funkcija ne može dokazati da business mutation i log imaju isti commit. Budući ili postojeći direct call može napraviti mutation bez loga ili log bez mutationa. `ChangeLog` nema hash chain, immutable DB trigger/role, sequence/correlation/request ID, retention/legal hold niti integrity verifier. Obična DB write capability može retroaktivno izmijeniti ili obrisati historiju.

Oba direktna suitea prolaze, ali to su samo 2 testa: jedan deterministic object-key diff i jedan reason helper test. Nisu testirani null/missing/empty/array/key-escaping slučajevi, recorder, Prisma schema, list, redaction, tamper, transactions, retention ili authorization. Popravke nisu implementirane.

## 2. Scope i inventar

- 10 produkcijskih TypeScript fajlova;
- 2 direktna speca;
- 276 direktno izmjerenih produkcijskih LOC (registar navodi 286);
- bez controllera i injectable servisa;
- više od 50 produkcijskih caller fajlova koriste record helper ili domain wrapper;
- 4 read call sitea koriste `listChangeLogs`;
- Prisma `ChangeLog`: entityType, entityId, reason, JSON diff, nullable actor FK i createdAt;
- indeksi samo `(entityType, entityId)` i `actorUserId`.

Ovo je posljednji pojedinačni modul. Cross-cutting audit 44 ponovo će obuhvatiti transaction discipline, Prisma DB privileges, logging/redaction i request correlation kroz cijeli backend.

## 3. Diff semantika — missing i null

`buildDeterministicDiff` flattenira obje strane u `Map<path,value>`. Za path koji ne postoji postavlja vrijednost `null`:

```text
previous = has(path) ? value : null
next     = has(path) ? value : null
```

Zbog toga su sljedeće promjene nevidljive:

- `{}` → `{field:null}`;
- `{field:null}` → `{}`;
- nested missing → null;
- null → deleted;
- array slot ili object property gdje je stvarna vrijednost null naspram odsustva.

Change log više ne može dokazati da je polje eksplicitno očišćeno ili fizički uklonjeno. Za konfiguraciju, SLA, routing i ticket form data ta razlika može biti poslovno bitna.

Potreban je eksplicitni sentinel/op model (`add/remove/replace`) umjesto overloadovanog null-a. Persisted entry treba imati `op`, `path` kao JSON Pointer i samo relevantne before/after vrijednosti.

**Status (W3.17, 2026-12-03): zatvoreno.** [`414`](../implementation/414-w317-ba-clog-01-missing-null-op-model.md).
`ChangeLogDiffEntry` je diskriminovana unija `add {path, after}` / `remove {path, before}` / `replace {path, before, after}`; strana koja ne postoji **nije zapisana** umjesto da bude `null`. `buildDeterministicDiff` odlučuje po prisustvu patha u flatten mapi, ne po vrijednosti, pa `{}` → `{field: null}` postaje `add` sa `after: null`, a `{field: null}` → `{}` postaje `remove` sa `before: null` — obje promjene su prije bile nevidljive. Legacy redovi bez `op` čitaju se kao `replace` (informacija je nepovratno izgubljena, pa se ne izmišlja) kroz `readChangeLogDiffEntry`, koji odbacuje neispravne zapise; `listChangeLogs` normalizuje na jednom mjestu. Potrošači: ticket history, setting redakcija i tri frontend prikaza (routing, SLA, config version) sada razlikuju „nije postojalo"/„uklonjeno" od eksplicitnog `null`. Dokaz: `build-deterministic-diff.missing-null.spec.ts` **7**, `read-change-log-diff-entry.spec.ts` **4**, frontend `change-log-diff-view.spec.ts` **4**. **Path escaping (JSON Pointer) nije dio ovog paketa** — ostaje `BA-clog-06`.

## 4. Prazne strukture i array semantika

`flattenJsonPaths` emituje samo primitive leaf. Prazan objekt ili array ne emituje ništa. Zato:

- `{field:{}}` i `{}` mogu izgledati isto;
- `{field:[]}` i `{}` mogu izgledati isto;
- `{}` ↔ `[]` na rootu daje prazan diff;
- replace primitive → empty container prikazuje samo remove primitive, ne novu strukturu;
- create/delete praznog resource snapshot-a može imati `changes:[]`.

Arrays se flatteniraju po indeksu. Insert na početak proizvodi replace za svaki kasniji element, a reorder izgleda kao masovna izmjena. Ne postoji stable-key array strategija niti whole-array marker.

JSON Pointer/RFC 6902 ili versionirani domain diff schema treba razlikovati container existence, add/remove/replace i opcionalno keyed collection semantics.

**Status (W3.18, 2026-12-03): zatvoreno za kontejnere.** [`415`](../implementation/415-w318-ba-clog-02-empty-containers.md).
**Status (W3.71, 2026-10-29): zatvoreno i za nizove.** [`439`](../implementation/439-w371-ba-clog-07-array-semantics.md).
Dva niza se više ne porede po indeksu: niz je jedna vrijednost, pa izmjena daje **jedan** `replace` na putanji niza sa oba cijela niza, a identični nizovi (uključujući objekte sa drugim redoslijedom ključeva) daju prazan diff. Umetanje na početak liste više ne izgleda kao izmjena svakog kasnijeg elementa, a reorder kao masovna izmjena — te tvrdnje su bile netačne, jer pozicija nije identitet. Keyed collection semantika (`/rules/<id>`) je odbijena: keyed putanja nije RFC 6901 pointer u niz (vratila bi drugi jezik putanja koji je `W3.70` uklonio), traži registar identiteta po kolekciji koji generic utility ne može pretpostaviti, a op model nema `move` pa reorder ni tada ne bi imao tačan izraz. Nepromijenjeno: niz↔objekat/`null` je `replace` (`W3.18`), cijeli niz kao `add`/`remove`, root niz na `''`. Posljedice: `config-versioning` asercije i brojači apply plana prevedeni na novu semantiku (brojači broje diff redove, pa je „obrisana sva pravila" `replaced: 1`), redakcija se i dalje spušta kroz cijeli niz (`redactedPaths` sa indeksom), frontend bez izmjene. Dokaz: `build-deterministic-diff.arrays.spec.ts` **12**, `change-log-redaction.spec.ts` **+1**, `change-log` **15 suita / 117 testova**.

`buildDeterministicDiff` više ne flattenira u mapu leafova; poredi čvorove rekurzivno. Isti tip na obje strane ⇒ rekurzija po djeci (kontejner ne dobija svoj red); kontejner naspram primitiva ili objekt naspram niza ⇒ **jedan** `replace` sa obje cijele vrijednosti; postoji samo jedna strana ⇒ `add`/`remove` sa vrijednošću kakva jeste, uključujući `{}` i `[]`. Root ima path `''` (JSON Pointer root), pa je i `{}` ↔ `[]` na rootu i root primitive sada vidljiv; `readChangeLogDiffEntry` zato prihvata prazan path. Odsutno podstablo je jedan red sa cijelom vrijednošću, a `flatten-json-paths.ts` je uklonjen jer ga je koristio samo stari diff. Dokaz: `build-deterministic-diff.containers.spec.ts` **10**. **Array semantika ostaje pozicijska** — `BA-clog-07`.

## 5. Path kolizije

Path se spaja tačkom bez escaping-a. Objekt `{ "a.b": 1 }` i `{ a: { b: 1 } }` oba daju `a.b`. Numeric object key i array indeks takođe se ne razlikuju. Ključevi sa tačkom već su mogući u dynamic form/config JSON-u.

To može spojiti dvije različite promjene u isti path Map entry i proizvesti pogrešan audit prikaz. JSON Pointer sa `~0/~1` escapingom ili segment array je obavezan.

**Status (W3.70, 2026-12-21): zatvoreno.** [`437`](../implementation/437-w370-ba-clog-06-json-pointer-paths.md).
Putanja je sada **RFC 6901 JSON Pointer** (`change-log-path.ts` je jedini vlasnik jezika): root `''`, token prefiksiran `/`, literalni `~` → `~0` i `/` → `~1`. `{ "a.b": 1 }` daje `/a.b`, a `{ a: { b: 1 } }` daje `/a/b` — dvije promjene ostaju dva reda, u oba smjera. Ključ sa `/` više ne izgleda kao dublja lokacija, a `~1` napisan rukom escapuje se u `~01` pa je transformacija povratna. Token `0` je isti za array indeks i numeric object key (tako RFC 6901 nalaže) — razlučuje se nad dokumentom, a promjena tipa kontejnera je **jedan `replace`** (`W3.18`), pa indeks i ključ nikad nisu lažni blizanci u istom diffu. `readChangeLogDiffEntry` odbija neispravan pointer (`~2`, goli `~`). Potrošači su migrirani: centralna redakcija sada čita **literalni leaf ključ** (ključ `token.value` se redaktuje kao cjelina; ranije su ga dijelili `token` i `value` i nijedan nije bio u katalogu secreta), `redactedPaths` govore isti pointer jezik, `domainOfPath` u planu primjene konfiguracije čita prvi token, a frontend prikaz dešifruje pointer (`$`, `a.b`, `items[0].name`, citiranje tokena koji bi se čitao kao ugniježđena putanja). Legacy dot redovi se čitaju i prikazuju kako su zapisani. Dokaz: `change-log-path.spec.ts` **11**, `build-deterministic-diff.path-collisions.spec.ts` **8**, +5 postojećih backend i +4 frontend testa; lokalno 188 suite / 1 146 testova (config-versioning + tickets + change-log) i 146 suite / 667 testova (settings + routing + sla + install) zeleno.

## 6. Centralni recorder ne provodi invariante

`recordChangeLog()` samo radi `changeLog.create`. Ne provjerava:

- reason nije blank i ≤512;
- `entityType === diff.resourceType`;
- `entityId === diff.resourceId`;
- action pripada create/update/delete;
- create ima prazan before, delete prazan after ili update stvarne changes;
- actor postoji/je dozvoljen ili je system actor eksplicitno klasifikovan;
- diff veličinu, dubinu, broj pathova i JSON runtime shape;
- redakciju;
- request/correlation/idempotency ID.

`requireChangeReason` je zaseban helper koji samo neki wrapperi pozivaju. Ticket automatski razlozi ga ne trebaju, ali centralni recorder mora barem validirati normalized nonempty reason ili imati explicit trusted system reason type. Trenutni string type ne razlikuje user input od katalogizovanog system reasona.

DB nema check constraint za reason/action/resource consistency, jer action/resource žive samo unutar JSON-a. Potrebni su typed command factory i DB-level minimalni checks.

**Status (W3.19, 2026-12-03): zatvoreno.** [`416`](../implementation/416-w319-ba-clog-03-recorder-invariants.md).
`recordChangeLog` sada validira red **prije** upisa (`assertChangeLogInvariants`): reason (trimovan, neblank, ≤512), subjekt (`entityType`/`entityId` neprazni), akcija iz kataloga, `diff.resource*` = subjekt, op-oblik svakog `changes` zapisa i JSON-serijalizabilnost snapshot-a, te akcija naspram stanja (create ima `after`, delete `before`, update obje strane). Neispravan red ne ostavlja ni jedan zapis. Novi `createChangeLogCommand` gradi diff **iz** subjekta, pa razdvajanje `entityType`/`resourceType` u kodu više nije moguće; devet wrappera je migrirano. Mjerenje cijelog suitea pokazalo je tri stvarno kontradiktorna reda — postavke `create` sa `changes: []`, brisanje članka sa `after` jednakim `before`, i povjerljivi pregled kao `update` sa praznim `before` — sva tri su popravljena. **Dvije preporuke audita su odbačene uz dokaz** („create ima prazan before" i „update ima stvarne changes"): routing loguje resolution snapshot, a idempotentan upis je stvarna operacija (825 i 97 pojavljivanja u korpusu). DB dobija `CHECK ... NOT VALID` za reason i subjekt (migracija `20271203100000_w319_change_log_row_invariants`), pa ni zaobilazak recordera ne može upisati prazan subjekt. Dokaz: `change-log-invariants.spec.ts` **10**, `change-log-command.spec.ts` **5**, `record-change-log.invariants.spec.ts` **4**, `change-log-invariants.integration.spec.ts` **4** (PostgreSQL).

## 7. Redaction i data minimization

Diff payload duplira podatke najmanje tri puta: kompletan `before`, kompletan `after`, zatim promijenjene before/after vrijednosti u `changes`. To povećava PII i storage exposure. Ticket wrapper rediguje confidential/sensitive tekst prema configu, što je pozitivno, ali utility nema centralni policy.

Rizici uključuju:

- settings snapshot može sadržati private/secret-like vrijednost;
- routing/SLA/config snapshot može sadržati emails, webhook/host podatke ili template text;
- ticket/form snapshots sadrže user-provided sadržaj;
- attachments/participants/time logs sadrže identifikatore;
- budući caller može proslijediti password/token/private key bez prepreke.

Potrebna je per-entity versionirana snapshot schema sa explicit allowlistom, registry secret exclusionom i redaction markerima (`[REDACTED]`, hash, changed=true). Centralni recorder treba odbiti forbidden key patterns i prevelik payload, a test treba iterirati setting registry i sensitive field catalog.

**Status (W3.20, 2026-12-04): zatvoreno.** [`417`](../implementation/417-w320-ba-clog-04-central-redaction.md).
Redakcija se sada izvršava **prije upisa**, na jednom mjestu (`redactChangeLogDiff` u `recordChangeLog`), i pokriva `before`, `after` i svaki `changes` zapis. Rječnik tajni je jedan (`common/redaction/sensitive-value-policy.ts`, `sensitiveKeyCatalog`) i dijele ga audit log i change log — audit log je prešao na njega bez promjene ponašanja, pa dvije liste više ne mogu divergirati. Tajna vrijednost postaje `[REDACTED]`, a putanja se pamti u novom opcionalnom polju `redactedPaths` (bez migracije: živi u JSON payloadu). **Odbijanje je svjesno odbačeno** u korist redakcije: `user.update` sa `passwordHash` je legitimna mutacija i odbijen red bi kaznio dostupnost zbog problema minimizacije podataka; red s markerom ostaje istinit, odbijen red ne kaže ni to. Per-entity politika je izvršna tabela (`change-log-redaction-policy.ts`): `setting` → `settings-visibility`, `ticket` → `ticket-confidential-policy`, ostalih 11 → centralna deny-lista, a spec čita izvor i pada ako politika pokazuje na poziv koji ne postoji. **PII se ne pseudonimizuje centralno** (v. §7 dokumenta 417): identifikatori služe atribuciji, a maskiranje bi učinilo historiju tiketa netačnom; minimizuju se gdje nastaju. Dokaz: `sensitive-value-policy.spec.ts` **7**, `change-log-redaction.spec.ts` **23** (18 tajnih imena × tri površine), `change-log-redaction-policy.spec.ts` **5**, `settings.change-log-redaction.spec.ts` **23** (iterira registar, ne ručnu listu), integracioni **+1** (PostgreSQL). Veličina/dubina je bila `BA-clog-16` — zatvoren u `W3.80` ([466](../implementation/466-w380-ba-clog-16-change-log-diff-budget.md)); dupliranje je `BA-clog-13`, read-time redakcija `BA-clog-10`.

**Status (W3.77, 2027-01-06): dupliranje zatvoreno.** [`445`](../implementation/445-w377-ba-clog-13-compact-change-log-diff.md).
Red je istu vrijednost nosio tri puta — u `before`, u `after` i u zapisu `changes` koji ju je opisuje. Verzija **4** zapisa pamti samo `{ op, path }`: to nije informacija nego pokazivač, jer ista vrijednost već stoji na tom putu u snapshotima koje red čuva. Čitač (`resolveChangeLogPathValue`) rehidrira `before`/`after` iz snapshotа prije nego što payload stigne do API-ja ili panela, pa **nijedan potrošač nije mijenjan**; zapis koji put ne resolvira se odbacuje i broji (`droppedEntries`), a vrijednost „prokrijumčarena" u zapis se ignoriše — kompaktan red je definisan time odakle čita, ne šta tvrdi. Ušteda je tačno veličina promijenjenih vrijednosti (mjeri se postojećim `largestDiffBytes`/`bytes` iz `W3.76`). **Delta-snapshot (`after` iz `before`+`changes`) nije urađen i svjesno je odložen**: svaki potrošač koji danas čita `diff.after` sirovo morao bi prvo da je pozove, a pogrešna rekonstrukcija bi tiho pokazala stanje koje nikad nije postojalo. Dokaz: `resolve-change-log-path` **6**, `build-persisted-change-log-diff` **6**, parser **+2**, chain spec ažuriran, modul `change-log` **283 testa**, ciljane suite **1143**.

## 8. Transaction atomarnost

`ChangeLogPrismaClient` zahtijeva samo `changeLog.create`, pa funkcija ne zna je li dobila transaction client ili root service. To olakšava unit test i reuse, ali correctness ostavlja calleru. Dio domena pravilno radi mutation + log u `$transaction`; drugi helperi mogu se pozvati poslije već commitovane mutacije ili prije nje.

Enterprise invariant mora biti: za state-changing operaciju koja zahtijeva change log, mutation i log commitaju zajedno ili koriste durable outbox/event sourcing. API može prihvatiti samo branded transaction context, a root convenience wrapper treba sam otvoriti transaction i izvršiti mutation callback.

Potrebna je repository-wide traceability matrica entity/action → mutation function → transaction test. Sam broj call siteova ne dokazuje coverage; mutation koja nikada ne pozove helper ostaje nevidljiva.

**Status (W3.16, 2026-12-03):** zatvoreno. [`413`](../implementation/413-w316-ba-clog-05-change-log-transaction.md).
`recordChangeLog` prihvata samo `ChangeLogTransaction`; `asChangeLogTransaction` **odbija root klijent** (`CHANGE_LOG_OUTSIDE_TRANSACTION`, prije ijednog upisa) jer Prisma uklanja `$connect`/`$disconnect` sa interaktivnog transaction klijenta — pa je to runtime provjera, ne konvencija. `withChangeLog(client, cb)` otvara transakciju za root klijenta, a već otvorenu transakciju **adoptira** (nested `$transaction` bi bila druga, odvojena transakcija). Sedam log helpera ide kroz `withChangeLog`; jedini stvarno neatomaran tok (`addLink`/`removeLink`: link, log i sistemski događaji + realtime publish prije commita) sada je jedna transakcija sa publish-om poslije commita. Traceability matrica (`change-log-contracts.ts`, 14 mjesta upisa) je **izvršna**: spec čita izvor i pada ako entity tip nema mjesto upisa, ako modul ne postoji, ako garancija iz matrice nema svoj marker u kodu ili ako bilo koji `recordChangeLog(...)` dobije sirov klijent. Dokaz: `record-change-log.transaction.spec.ts` **5**, `change-log-contracts.spec.ts` **5**, `change-log-transaction.integration.spec.ts` **4** (stvarni PostgreSQL: root klijent odbijen, zajednički commit, zajednički rollback).

## 9. Tamper evidence i append-only zaštita

Za razliku od `AuditLog`, `ChangeLog` nema hash chain, previous hash, checkpoint, verifier niti append-only DB role/trigger. Prisma schema ne sprečava update/delete. Aplikacija trenutno možda nema javni update/delete API za changelog, ali kompromitovan app credential ili bug može retroaktivno promijeniti historiju.

Nema monotonog sequence broja; `createdAt` može biti jednak za više redova, pa total ordering nije determinističan. Nema requestId, transactionId, causationId ili config version koji povezuje više redova jedne operacije.

**Status (W3.78, 2027-01-07): zatvoreno za red, korelaciju i idempotenciju.** [`446`](../implementation/446-w378-ba-clog-14-change-log-correlation.md).
`ChangeLog.sequence` (`BIGINT`, iz jedne database sekvence preko `nextval` na koloni) je totalni red za cijeli log: atomičan i monotono rastući bez locka, sa prazninama koje su očekivane — to je red, ne brojač. **Stari redovi nisu numerisani** (`sequence = NULL`); čitač to kaže umjesto da izmišlja red iz `createdAt`-a, isto kao `hashVersion = 0` prije lanca. Red nije u hash envelope-u (baza ga dodjeljuje pri upisu), ali ga verifikator provjerava: `sequence` mora rasti duž lanca unutar particije (`SEQUENCE_OUT_OF_ORDER`). `requestId` dolazi iz istog `AsyncLocalStorage`-a koji puni access log, `causationId` imenuje pozivalac koji zna uzrok, a `idempotencyKey` + unique index `(entityType, idempotencyKey)` čine replay **nemogućim** (rekorder prevodi `P2002`/`23505` u `CHANGE_LOG_IDEMPOTENCY_REPLAY`); NULL ključevi nisu pogođeni. Hash **v3** commit-uje se na tri korelacijska ida, pa prepisan `requestId` ruši verifikaciju. API nosi `sequence` (decimalni string — `BIGINT` iznad 2^53 bi se zaokružio), `requestId` i `causationId`; `change-log-integrity.js trace --request|--causation` čita po korelaciji u redoslijedu `sequence`. **Nije urađeno, svjesno:** `transactionId` kolone nema (Prisma ne izlaže xid bez upita po redu, a `xid8` bi bio drugi red koji se takmiči sa `sequence`; redovi iste transakcije dijele `requestId`/`causationId`), backfill-a nema, i prenošenje HTTP idempotency ključa u log automatski nije urađeno. Dokaz: `change-log-correlation` **6** + integracioni **3** (PostgreSQL), verifikator **+5**, rekorder **+4**, hash **+1**, lista **+2**, CLI **+4**, modul `change-log` **318 testova**, ciljane suite **1061**.

Ako change log služi samo UX historiji, dokumentacija mora to jasno reći i security/compliance dokaz ostaviti AuditLogu. Ako služi dokazivosti konfiguracijskih promjena, treba append-only privilege separation, tamper-evident chain/checkpoints i verification job.

**Status (W3.72, 2026-12-07): zatvoreno.** [`440`](../implementation/440-w372-ba-clog-08-append-only-chain.md).
`ChangeLog` ima hash chain po particiji (`entityType`): `previousHash` + `hash` (SHA-256 nad fiksnim envelopeom koji uključuje `prev`, `id`, `at`, particiju, subjekt, razlog, aktora i **digest** diffa), `hashVersion` (`0` = red prije lanca, neprovjerljiv po konstrukciji) i `sealedAt` (red čiji je sadržaj legitimno prepisan). Upis uzima `pg_advisory_xact_lock` prije čitanja glave i pomjera `createdAt` na `max(now, head+1ms)`, pa particija ne može dobiti fork niti dva reda u istoj milisekundi. Baza odbija `UPDATE`/`DELETE`/`TRUNCATE` (`42501`, `CHANGELOG_APPEND_ONLY`) osim unutar **imenovane** maintenance sesije (`app.change_log_maintenance` + obavezan razlog), a svaki dozvoljeni statement upisuje red u `ChangeLogMaintenance` (operacija, broj redova, korisnik, razlog) — evidencija je i sama append-only. `ChangeLogCheckpoint` objavljuje glavu i granični red po particiji, pa `verify --checkpoint=latest` ne prijavljuje legitiman retention kao tampering. Verifikator (`verifyChangeLogChain`, CLI `change-log-integrity.js verify|checkpoint`, exit 0/2) imenuje prvi prekid (`LINK_MISMATCH`, `HASH_MISMATCH`, `LEGACY_AFTER_CHAIN`) i broji legacy i sealed redove umjesto da ih proglasi ispravnim. Migracija `20271221100000_w372_change_log_chain` je add-only. **Otvoreno i dokumentovano:** lanac je po domenu, checkpoint nije potpisan, a maintenance sesija je dozvola unutar istog DB credentiala — prava privilege separation i potpisani anchor ostaju zaseban posao (`BA-clog-14`/`-12` kontekst). Dokaz: nove suite `compute-change-log-hash` **7**, `append-change-log-chain-entry` **7**, `verify-change-log-chain` **12**, `change-log-checkpoint` **11**, `record-change-log.chain` **4**, `enter-change-log-maintenance` **5**, `change-log-integrity` **7**, `change-log-append-only.integration` **7**; `change-log` **21 suita / 169 testova**, pun backend **1132 suite / 7600 testova**.

## 10. Actor lifecycle

`actorUserId` je nullable i FK koristi `onDelete:SetNull`. Nakon hard deletea usera changelog gubi stabilni actor ID; ostaje samo null. `listChangeLogs` prikazuje aktuelni displayName, ne display name u trenutku promjene. Rename korisnika retroaktivno mijenja prikaz historije.

System actor i “actor deleted” nisu razlikovani. Potrebni su immutable actor snapshot (`actorType`, stable subject ID/pseudonym, display label at event time) i privacy-aware pseudonymization koja ne uništava accountability. Actor deletion policy mora biti usklađena s retention/legal basisom.

**Status (W3.73, 2026-12-22): zatvoreno.** [`441`](../implementation/441-w373-ba-clog-09-actor-snapshot.md).
Recorder sada čita aktera **jednom, unutar transakcije promjene** i upisuje snapshot: `actorType` (`system`/`user`), `actorSubject` (kopija id-a, ne referenca — `onDelete: SetNull` više ne može obrisati atribuciju) i `actorLabel` (ime u trenutku upisa, zamrznuto). Read path koristi snapshot umjesto živog `displayName`, pa rename ne mijenja historiju; red bez ljudskog aktera je `system`, a red stariji od snapshota je `unknown` — `NULL` se ne čita ni kao jedno ni kao drugo. Tri polja su uključena u hash envelope **v2** (W3.72 `v1` redovi se provjeravaju svojim envelopeom, nepoznata verzija je prekid), pa se red ne može re-atribuirati i dalje verifikovati. `deleteUser` prije brisanja kopira id u `actorSubject` za redove bez snapshota (unutar imenovane maintenance sesije) — kopira se identifikator koji red već sadrži, ne ime, jer `W2.47` na delete putu ime ne čita. Anonimizacija zamjenjuje `actorLabel` markerom `[erased]` i **zadržava** subjekt: ime je lični podatak, „isti akter je napisao ove redove" je odgovornost. **Bez backfill-a:** popuniti `actorLabel` današnjim imenom bilo bi upravo tvrdnja koju paket ukida. Dokaz: `change-log-actor` **12**, `preserve-change-log-actor` **5**, `list-change-logs` **5**, `change-log-actor.integration` **4** (PostgreSQL: rename, delete, legacy kopija, lanac), `anonymization.integration` **+1**; hash **+6**, append **+2**, verifier **+5**, recorder **+3**; pun backend **1075 suita / 6813 testova**. Ograničenja: stariji redovi ostaju bez snapshota, običan `deleteUser` nije erasure i ne uklanja ime iz historije.

**Status (W3.82, 2026-10-29): zatvoreno i za čitanje.** [`468`](../implementation/468-w382-ba-clog-18-actor-kinds.md).
`W3.73` je popravio **zapis**, ali su potrošači i dalje sažimali tri činjenice u jednu rečenicu. Ticket history nije ni dobijao vrstu aktera (`load-ticket-history` je prosljeđivao samo `actorName`), a routing i SLA panel su imali `actorType`/`actorDeleted`/`actorLabelErased` u odgovoru i ignorisali ih: `actorName ?? „Sistem"` prijavljivao je **obrisan račun** kao sistem, a `actorDisplayName ?? „Nepoznat akter"` prijavljivao je **scheduler** kao nepoznatog aktera. Sada `TicketHistoryEntry` nosi `actorType`, `actorSubject`, `actorDeleted` i `actorLabelErased` iz iste stranice (bez novog upita i bez migracije), a `changeLogActorLabel()` je jedino mjesto koje odlučuje šta ekran kaže — devet stanja, uključujući „korisnik bez imena" i stariji payload bez `actorType` (koji se **ne** čita kao „sistem"). `deleted` ostaje oznaka, a ne četvrta vrijednost `actorType`: `actorType` je u hash envelope-u **v2**, pa bi promjena rječnika tražila re-hash; red je napisao korisnik, a „račun više ne postoji" je činjenica o računu koju izvodi čitanje (`actorUserId IS NULL` + `actorSubject`). Dokaz: `load-ticket-history` **9 → 11**, `change-log-actor-label` **9** (nov), `describe-ticket-activity` **6** (nov), `routing-change-log-panel` **+1**; pun backend **1165 suita / 7517 testova** (62/440/663 po putanji), frontend **495 / 2033**. Svjesno van opsega: forward history i javna aktivnost (tabele bez actor snapshota — tražile bi kolonu i migraciju) i audit-log kartica (`BA-audit-*`).

## 11. Read API helper

`listChangeLogs` filtrira entityType i opcionalni entityId, ali nema:

- cursor/pagination;
- `take`/hard limit;
- date range;
- OU/service scope;
- authorization;
- redaction po vieweru;
- schema validation/migration;
- deterministic tie-break (`createdAt desc, id desc`).

Caller mora sve to osigurati. Postoje routing, SLA i ticket-history read putanje. Za entity type sa dugom historijom helper učitava sve redove, actor join i puni JSON diff u memoriju/response. To je availability i data-exposure rizik.

Helper castuje DB JSON u `ChangeLogDiffPayload` bez runtime validacije. Legacy/corrupt row može srušiti frontend ugovor ili unijeti neočekivane strukture. Potreban je versioned parser i safe legacy fallback.

**Status (W3.74, 2026-12-22): zatvoreno za limit/opseg/redoslijed.** [`442`](../implementation/442-w374-ba-clog-10-bounded-history-reads.md).
Neograničeni `listChangeLogs` je **uklonjen**; svi čitači idu kroz `listChangeLogPage`, koja odbija upit bez opsega (`CHANGE_LOG_LIST_SCOPE_REQUIRED`) osim kad pozivalac izričito tvrdi `authorizedDomainRead` (admin lista routing historije, gdje je autorizacija već izvršena u servisu), traži `take` u `1..200` (`CHANGE_LOG_LIST_TAKE_INVALID`) i vraća `take+1` red radi `hasMore`. Redoslijed je `createdAt desc, id desc` sa cursorom `(createdAt, id)`, pa granica stranice ne može preskočiti ni ponoviti red. `reasons` i datumski opseg su **u SQL-u** (i u `total` upitu), obrnut opseg je greška. Ticket history — jedini neograničeni potrošač — sada čita jednu stranicu sa `reason = update` filterom u bazi i vraća `{ items, truncated }`; panel kaže da postoje starije izmjene umjesto da prikaže prozor kao cijelu historiju.

**Read-time redakcija po gledaocu nije uvedena, svjesno:** `W3.20` redaktuje prije upisa, pa druga redakcija na čitanju može samo da se raziđe sa prvom. Usput popravljen read-path defekt: ticket history od `W3.70` nije prikazivao nijednu izmjenu jer je `fieldByPath` ostao na dot-ključevima dok je putanja postala JSON Pointer — sada prima oba oblika. Dokaz: `list-change-logs.query` **17**, `load-ticket-history` **9**, `ticket-activity-list` **3**, `use-ticket-context` **+1**; backend **1137 suita / 7669 testova** (7181 prošlo), frontend **491 / 1998**.

**Status (W3.83, 2026-10-29): zatvoreno i za tie-break.** [`469`](../implementation/469-w383-ba-clog-19-read-order-tie-break.md).
`createdAt` nije jedinstven, pa `ORDER BY "createdAt"` ne kaže koji je red prvi — kaže baza, po pravilima koja nisu dio podataka (plan, `VACUUM`, replika). `W3.74` je tie-break uveo za stranicu, a onda je pravilo rukom prepisano na šest mjesta; jedna kopija se razišla: `purgeSealedChangeLogs` je tražio „najnoviji checkpoint" po `createdAt` **sam**, dok je CLI tražio `(createdAt desc, id desc)` — dva odgovora na pitanje od kojeg zavisi koji red smije biti obrisan. Redoslijedi su sada vrijednosti u `change-log-order.ts` (`changeLogNewestFirst`, `changeLogOldestFirst`, `changeLogChainOrder`, `changeLogSequenceOrder`, `latestCheckpointOrder`), svaki totalan (zadnja riječ `id`) i svaki vraća novi niz; svih osam call sites ih koristi, a purge i CLI dijele **istu** definiciju checkpointa. `id` je UUID: red je proizvoljan, ali stabilan — to je sve što tie-break mora biti. `sequence` ne zamjenjuje par jer je `NULL` za redove prije `W3.78`. Dokaz: guard spec **4** (pao prije popravke na `change-log-retention.ts`, pa prošao; sada traži i da red dolazi iz helpera, da svaki vremenski red završava `id`, i da ima ≥ 8 call sites), `change-log-order` **6**, retention **17 → 18**; modul `change-log` **39 suita / 360 testova**, `src/cli` **10 / 71**, pun backend **1167 suita / 7528 testova**. Svjesno van opsega: monotoni ID (nova kolona), particionisanje i backfill `sequence`; guard gleda samo change-log modul i integritetni CLI.

**Status (W3.75, 2026-12-29): zatvoreno i za validaciju perzistiranog JSON-a.** [`443`](../implementation/443-w375-ba-clog-11-versioned-diff-parser.md).
`entry.diff as ChangeLogDiffPayload` više ne postoji. Pisac sada **kaže** po kojim je pravilima red napisan (`version: 2` unutar `Json` payload-a, pa ga pokriva i diff digest koji lanac hash-eva commit-uje), a čitač ima četiri odgovora umjesto jednog: `current` (strogo), `legacy` (tolerantno — stari red se ne može popraviti, ali se mora prikazati), `unsupported` (red iz **novijeg** builda se ne interpretira) i `invalid` (nije objekat, verzija nije verzija, akcija nije akcija, snapshot nije JSON). Vrijednosti prolaze kroz `readJsonValue` (iterativni obilazak sa lancem predaka: ciklus se odbija bez stack overflow-a, dijeljena vrijednost nije ciklus) umjesto casta. `ChangeLogListEntry.diff` je zato `ChangeLogDiffPayload | null` — prazna lista `changes` je tvrdnja „ništa se nije promijenilo" i ne koristi se za „ne mogu ovo pročitati" — uz `diffStatus`, `diffVersion` i `diffDroppedEntries`; routing i SLA panel razlikuju „novija verzija" od „oštećen zapis" i prijavljuju odbačene unose. Bez migracije: verzija živi u payload-u. **Nije uvedeno, svjesno:** writer-side budžet dubine/veličine/ciklusa (`BA-clog-16` — isporučen u `W3.80`, [466](../implementation/466-w380-ba-clog-16-change-log-diff-budget.md)), semantička validacija domena i read-time redakcija. Dokaz: `read-json-value` **7**, `parse-persisted-change-log-diff` **12**, `routing-change-log-panel` **4**, ažuriran chain spec (verzija je dio digesta).

## 12. Retention i storage growth

Schema nema retention timestamp/policy, partitioning, payload size limit ili archive marker. `before`+`after` snapshotovi mogu biti veliki; svaki ticket update može ponovo spremiti cijeli description/formData i arraye. Indeks `(entityType,entityId)` podržava entity history, ali ne retention scan po createdAt jer nema createdAt indeks.

Nema metrics za row count, bytes/day, largest diff, write failure ili redaction count. Nema purge/legal hold/export lifecyclea. Privacy retention treba biti per entity class; config history i ticket PII ne moraju imati isti rok.

**Status (W3.76, 2027-01-05): zatvoreno za `createdAt` indeks, sealing, retention scan, legal hold, purge i storage budžet.** [`444`](../implementation/444-w376-ba-clog-12-change-log-retention.md).
Retention sada **pečati** red umjesto da ga prepisuje u oblik bez verzije: `diff` postaje `{ "version": 3, "sealed": { "reason": "retention" } }`, red ostaje (svaki kasniji red u particiji linkuje na njegov hash), a `sealedAt` postavlja database trigger u istoj naredbi. Čitač vraća `status: 'sealed'` + `sealedReason` (i prepoznaje stari `{ redacted }` marker po tačnom obliku), a routing/SLA panel razlikuje „novija verzija", „oštećen zapis", „uklonjeno retentionom" i „uklonjeno zahtjevom za brisanje". Novi indeks `(entityType, createdAt, id)` je ono što retention scan uopšte čini izvedivim (migracija `20271229100000_w376_change_log_retention`, nedestruktivna). Period je **po entity klasi** (`changeLogRetentionPeriods`), scan je ograničen (`take` 1..500, obavezne klase, `createdAt asc, id asc`) i izuzima subjekte pod legal holdom (`Ticket.legalHoldAt`, `User.legalHoldAt`). Brisanje (`purgeSealedChangeLogs`) je dozvoljeno **samo** za pečaćene redove koje pokriva objavljen checkpoint (`CHANGE_LOG_PURGE_CHECKPOINT_REQUIRED` inače) i ide isključivo kroz `deleteChangeLogRows` — nikad direktnim `deleteMany`. Rast se mjeri u **bajtovima koje baza drži** (`pg_column_size`) po entity klasi, sa `largestDiffBytes` i brojem sealed redova, i poredi sa budžetom koji daje operater (`CHANGE_LOG_STORAGE_MAX_ROWS`/`_BYTES`); komande su `preview`, `seal`, `purge`, `storage` (`src/cli/change-log-retention.ts`). **Nije uvedeno, svjesno:** particionisanje tabele, automatsko zakazivanje unutar privacy retention frameworka (period po entity klasi je druga osa od kategorija po domenu) i export lifecycle. Dokaz: `change-log-retention` **17**, `change-log-storage-report` **6**, parser **+6**, panel **+2**, modul `change-log` **270 testova**.

## 13. Determinizam i runtime JSON

Object keys se sortiraju i diff paths se sortiraju, što daje stabilan output za obični JSON. Ali TypeScript `JsonValue` nije runtime zaštita. `NaN`, Infinity, Date, undefined, BigInt, cyclic object ili ekstremno dubok input mogu dati transformaciju, exception ili stack overflow. `toPersistedDiff` radi JSON stringify/parse tek poslije diff izračuna; canonicalizer može već rekurzivno pasti.

`localeCompare` može imati ICU/locale varijacije između runtime buildova za Unicode ključeve. Za canonical security representation treba byte/codepoint deterministic comparator i canonical JSON standard.

**W3.81 (2026-11-26):** kanonski red je sada odluka, ne osobina runtime-a. `compareCanonicalJsonStrings`
(`canonical-json-order.ts`) poredi po **kodnoj tački**, što je i UTF-8 byte order — bez locale-a, bez ICU-a, bez
normalizacije; `sortCanonicalJsonStrings` je njegov sort. `canonicalizeJsonStable` sortira ključeve tim redom, a
`buildDeterministicDiff` njime sortira i `changes`; tie-breakovi u verifikatoru (`chainPartition`, `id`) i CLI ispis
particija koriste isti comparator. Pošto diff digest ulazi u hash reda, pravilo je **verzionisano**:
`changeLogHashVersions.v4` nosi isti envelope kao v3, a razlikuje se samo po tome što se digest uzima nad kodno-tačkastim
kanonskim oblikom; `computeChangeLogDiffDigest(diff, version)` zato traži verziju kao obavezan argument, a verifikator
bira pravilo po `hashVersion` samog reda. Zamrznuti `canonicalizeJson` (kolacija) ostaje za redove v1–v3 i za module čiji
je digest njihov vlastiti ugovor (audit log, idempotency, outbox — novi nalaz). Namjerno **nije** RFC 8785 (JCS), koji
sortira po UTF-16 code unit-ima: astralni znak je po UTF-16 ispred U+E000–U+FFFF, a po kodnoj tački iza njega; artefakt
je SHA-256 nad UTF-8, pa red bajtova nosi dokaz. Bez migracije: `hashVersion` je postojeći `Int` bez `CHECK`-a. Detalji:
[467](../implementation/467-w381-ba-clog-17-canonical-json-order.md).

Maksimalna dubina, broj nodeova, string length i serialized bytes moraju biti ograničeni prije canonicalizationa.

**W3.80 (2026-11-25):** ograničenja su sada u kodu, ne u preporuci. `assertChangeLogDiffBudget` mjeri `before` i `after`
**zajedno** prije `canonicalizeJson`, a `recordChangeLog` ga poziva kao prvu naredbu — prije redakcije, hash-a lanca i
ijednog upita. Ne-JSON vrijednost (ciklus, `NaN`/`Infinity`, `BigInt`, `undefined`, funkcija, `Date`, instanca klase) se
odbija kao `CHANGE_LOG_DIFF_NOT_JSON` i imenuje putanju; prekoračenje dubine 32, 50 000 čvorova, 262 144 znaka ili
1 MiB serijalizovanih bajtova kao `CHANGE_LOG_DIFF_BUDGET_EXCEEDED`. Prolaz je iterativan sa lancem predaka, pa je
dijeljeno dijete legalno, a ciklus greška. Bajtovi se računaju bez `JSON.stringify` cijelog payloada. Odbijeni diff ne
ostavlja ni red ni chain zapis ni advisory lock. Uz to je popravljena projekcija config snapshota, koja je sekciju van
scopea postavljala na `undefined` (ključ koji `JSON.stringify` tiho briše) — sada je odsutna. Detalji:
[466](../implementation/466-w380-ba-clog-16-change-log-diff-budget.md).

## 14. Test dokaz

### 14.1 Šta je audit tvrdio (2026-09, sačuvano)

Pokrenuta su bila **dva** direktna suitea — `build-deterministic-diff.spec.ts` i
`require-change-reason.spec.ts` — i rezultat je bio **2/2 suitea, 2/2 testa**. Uz to je
stajala lista od šesnaest tokova pod naslovom „Nisu dokazani": missing/null, empty
object/array, array insert/reorder, dotted/numeric keys, create/delete semantics,
recorder reason enforcement, mismatch invariants, redaction, transaction rollback,
Prisma persistence/list, pagination/auth, actor deletion, tamper verification,
retention, oversized/deep/cyclic/non-JSON input i cross-module mutation coverage.

Ta rečenica više nije tvrdnja o modulu. Nakon `W3.17`–`W3.83` modul ima **45 spec
fajlova i 395 testova** (372 aktivna, 23 integraciona koja traže Postgres), a tvrdnja
„2/2" je mjerila paket, ne modul.

### 14.2 Matrica tokova (`W3.84`, `BA-clog-20`)

Svaki tok koji modul obećava ima **red** u `backend/src/modules/change-log/change-log-test-matrix.ts`:
`id`, jedna rečenica obećanja, fraze ovog audita koje ispunjava i **tačni naslovi testova**
koji ga dokazuju.

| red | obećanje | spec fajlova |
| --- | --- | ---: |
| `diff-op-model` | odsutno / `null` / prazno su tri različite činjenice; create/delete zadržavaju smjer | 4 |
| `diff-arrays` | promijenjena lista je jedna zamjena, ne pomjeranje svakog elementa | 1 |
| `diff-pointer-paths` | ključ koji liči na put ostaje ključ (RFC 6901) | 3 |
| `diff-canonical-order` | red kodnih tačaka, totalan, bez ICU-a (`W3.81`) | 1 |
| `diff-compaction` | upisani diff nosi operaciju i put; svaka verzija se razriješi | 3 |
| `diff-budget` | ne-JSON / preduboko / preširoko se odbija prije upisa (`W3.80`) | 2 |
| `recorder-invariants` | protivrječan red se ne upisuje (razlog, akcija, resurs) | 3 |
| `recorder-transaction` | izmjena i red se commit-uju ili vraćaju zajedno (`W3.16`) | 2 |
| `recorder-redaction` | tajna ne stiže u red; marker i put stižu (`W3.20`) | 3 |
| `recorder-chain` | red je vezan za glavu particije i hashiran s akterom i korelacijom | 3 |
| `chain-verification` | prepisan / obrisan / presložen red verifikator imenuje | 3 |
| `append-only-guard` | update/delete/truncate van imenovane sesije su odbijeni | 3 |
| `actor-attribution` | akter je činjenica trenutka pisanja (`W3.73`, `W3.82`) | 2 |
| `correlation-idempotency` | red se spaja sa zahtjevom; replay se odbija (`W3.78`) | 3 |
| `history-reads` | čitanje je ograničeno i scoped, red ima `id` tie-break (`W3.83`) | 4 |
| `retention-storage` | pečat prije brisanja, bez legal holda, bez checkpointa nema purge (`W3.76`) | 2 |
| `mutation-coverage` | svaka izmjena logovane tabele ima pisca ili razlog (`W3.79`) | 2 |
| `proof-matrix` | ova tabela se provjerava (`W3.84`) | 1 |

Ukupno **18 redova**, **45 spec fajlova**, **122 naslova** i **16/16** fraza iz §14.1.

### 14.3 Kako se to drži (guard, ne proza)

`change-log-test-matrix.spec.ts` čita spec fajlove modula **sa diska** i crven je kada:
red imenuje naslov kojeg nema, red imenuje fajl kojeg nema, postoji spec koji nijedan red
ne pominje, fraza ovog audita nema red, ili **kod greške** iz `changeLogErrorCodes` nije
imenovan ni u jednom specu. Šest testova hrani checker sintetičkim redovima — guard koji
se ne može zacrveniti ne dokazuje ništa.

Prava rupa koju je matrica našla: **`CHANGE_LOG_CHAIN_RECORD_INVALID`** je bio jedini kod
bez ijednog testa koji ga imenuje (`change-log-checkpoint.spec.ts` je tražio samo
`toThrow(ChangeLogError)`). Tri refusala checkpointa sada traže taj kod
(`expectChainRecordRefusal`), pa kod ne može biti preimenovan niti izbačen bez crvenog testa.

### 14.4 Dokaz (izvršeno 2026-12-11)

| provjera | rezultat |
| --- | --- |
| `npx jest src/modules/change-log` | 45 suita: **40 prošlo**, 5 preskočeno (integracioni); **372 testa prošla**, 23 preskočena |
| `change-log-test-matrix.spec.ts` | **12/12** |
| `change-log-checkpoint.spec.ts` | **20/20** |
| `unprovenChangeLogErrorCodes` nad `git show HEAD` checkpoint specom | `['chainRecordInvalid']` — bilo crveno prije paketa |
| `npm run build`, `npm run lint` | build prolazi; lint **0 grešaka** |

### 14.5 Šta ovo ne tvrdi

Ne mjeri pokrivenost grana (matrica tvrdi *postojanje dokaza po toku*, ne izvršenje svake
grane). Ne vidi raw SQL — ograničenje iz `W3.79` ostaje. Pet integracionih suita traži
Postgres i preskočeno je lokalno; njihov dokaz daje job `Backend PostgreSQL + Redis
integration`. Detalji paketa: [470](../implementation/470-w384-ba-clog-20-change-log-test-matrix.md).

## 15. Pozitivni nalazi

1. Object keys i output paths imaju determinističko sortiranje za osnovni JSON.
2. Before/after se canonicalizuju prije diffa.
3. Reason helper trimuje i ograničava na 512 znakova.
4. Recorder prima minimalni transaction-compatible client shape.
5. Prisma ima entity history i actor indekse.
6. Actor FK sprečava dangling active user reference.
7. Ticket wrapper ima specifičnu confidential/sensitive redakciju.
8. Više važnih caller tokova upisuje log unutar business transakcije.
9. Oba direktna suitea su zelena.

## 16. Registar nalaza

| ID          | Severity | Nalaz                                                                                              | Status   |
| ----------- | -------- | -------------------------------------------------------------------------------------------------- | -------- |
| BA-clog-01  | P1       | Missing path se predstavlja kao null; add/remove null promjene potpuno nestaju                     | zatvoreno (W3.17, [414](../implementation/414-w317-ba-clog-01-missing-null-op-model.md)) |
| BA-clog-02  | P1       | Prazni objekti/nizovi nemaju path; create/delete/replace može imati netačan ili prazan diff         | zatvoreno (W3.18, [415](../implementation/415-w318-ba-clog-02-empty-containers.md)) |
| BA-clog-03  | P1       | Recorder ne provodi reason/action/entity/resource invariants i dopušta međusobno kontradiktoran red | zatvoreno (W3.19, [416](../implementation/416-w319-ba-clog-03-recorder-invariants.md)) |
| BA-clog-04  | P1       | Nema centralne redakcije/allowliste; before/after/changes mogu trajno duplicirati secret/PII        | zatvoreno (W3.20, [417](../implementation/417-w320-ba-clog-04-central-redaction.md)) |
| BA-clog-05  | P1       | Transaction atomarnost nije dio API ugovora; mutation i log mogu commitati odvojeno                | zatvoreno (W3.16, [413](../implementation/413-w316-ba-clog-05-change-log-transaction.md)) |
| BA-clog-06  | P2       | Dot path bez escaping-a kolidira sa literal dotted keyem i array/numeric segmentima                | zatvoreno (W3.70, [437](../implementation/437-w370-ba-clog-06-json-pointer-paths.md)) |
| BA-clog-07  | P2       | Array indeks diff pretvara insert/reorder u netačnu/noisy seriju replace promjena                  | zatvoreno (W3.71, [439](../implementation/439-w371-ba-clog-07-array-semantics.md)) |
| BA-clog-08  | P2       | Nema append-only DB zaštite, hash chain/checkpoint ni integrity verifier                           | zatvoreno (W3.72, [440](../implementation/440-w372-ba-clog-08-append-only-chain.md)) |
| BA-clog-09  | P2       | Actor SetNull i live displayName gube/stvaraju retroaktivnu attribution semantiku                  | zatvoreno (W3.73, [441](../implementation/441-w373-ba-clog-09-actor-snapshot.md)) |
| BA-clog-10  | P2       | List helper nema pagination/limit/date/scope/authorization i može učitati cijelu historiju         | zatvoreno (W3.74, [442](../implementation/442-w374-ba-clog-10-bounded-history-reads.md)) |
| BA-clog-11  | P2       | Persisted JSON se castuje bez version/schema validacije                                            | zatvoreno (W3.75, [443](../implementation/443-w375-ba-clog-11-versioned-diff-parser.md)) |
| BA-clog-12  | P2       | Nema retention/legal-hold/partitioning/createdAt index ni storage-growth budžeta                   | zatvoreno (W3.76, [444](../implementation/444-w376-ba-clog-12-change-log-retention.md)) |
| BA-clog-13  | P2       | Before+after+changes višestruko dupliraju velike/confidential vrijednosti                          | zatvoreno (W3.77, [445](../implementation/445-w377-ba-clog-13-compact-change-log-diff.md)) |
| BA-clog-14  | P2       | Nema request/transaction/causation/idempotency ID-a ni total order sequence                       | zatvoreno (W3.78, [446](../implementation/446-w378-ba-clog-14-change-log-correlation.md)) |
| BA-clog-15  | P2       | Nema repository-wide entity/action → mutation coverage dokaza                                     | zatvoreno (W3.79, [447](../implementation/447-w379-ba-clog-15-mutation-coverage.md)) |
| BA-clog-16  | P3       | Runtime ne ograničava JSON tip, dubinu, node count, string/serialized bytes ili cikluse            | zatvoreno (W3.80, [466](../implementation/466-w380-ba-clog-16-change-log-diff-budget.md)) |
| BA-clog-17  | P3       | Unicode `localeCompare` nije eksplicitni canonical byte/codepoint comparator                       | zatvoreno (W3.81, [467](../implementation/467-w381-ba-clog-17-canonical-json-order.md)) |
| BA-clog-18  | P3       | Unknown/system/deleted actor nisu eksplicitno različiti                                           | zatvoreno (W3.82, [468](../implementation/468-w382-ba-clog-18-actor-kinds.md)) |
| BA-clog-19  | P3       | Read ordering nema ID tie-break za jednake createdAt vrijednosti                                  | zatvoreno (W3.83, [469](../implementation/469-w383-ba-clog-19-read-order-tie-break.md)) |
| BA-clog-20  | P3       | Samo 2 testa; recorder/list/schema/redaction/transaction/tamper tokovi nisu direktno testirani     | zatvoreno (W3.84, [470](../implementation/470-w384-ba-clog-20-change-log-test-matrix.md)) |

## 17. Ključne korekcije

- **01–02,06–07:** RFC 6902/JSON Pointer op model sa explicit add/remove/replace i container markerima.
- **03:** centralni typed recorder/factory, normalized required reason i DB checkovi za redundantne kolone.
- **04,13:** per-entity allowlisted snapshot schema, secret registry/redaction i payload minimization.
- **05,15:** branded transaction API i automatska mutation coverage matrica/contract test.
- **08,14:** append-only DB role/trigger, sequence, request/transaction IDs i tamper-evident chain ako je compliance dokaz.
- **09,18:** immutable privacy-aware actor snapshot i explicit SYSTEM/USER/DELETED tip — `deleted`/`erased` kao oznake čitanja, jer je `actorType` u hash envelope-u v2 (`W3.82`).
- **10–12,19:** cursor/date/scope/auth read contract, versioned parser, retention/legal hold, createdAt+id indeks — tie-break kao jedna vrijednost u `change-log-order.ts`, ne šest kopija (`W3.83`).
- **16–17,20:** canonical JSON standard, hard complexity limiti i proširena security/integration test matrica.

## 18. Baseline score

| Presjek                      | Težina | Ocjena |
| ---------------------------- | -----: | -----: |
| A. Arhitektura i granice     |    10% |   4,20 |
| B. API i ugovori             |    12% |   3,80 |
| C. Auth/authz/scope          |    15% |   3,90 |
| D. Poslovna pravila/stanje   |    13% |   3,10 |
| E. Podaci/Prisma/transakcije |    13% |   3,20 |
| F. Sigurnost/privatnost      |    12% |   3,00 |
| G. Async/integracije         |     8% |   4,30 |
| H. Testovi/dokazivost        |    10% |   2,70 |
| I. Operativnost/perf.        |     7% |   3,20 |
| **Ukupno**                   | **100%** | **3,57/10** |

Ponderisani rezultat i konačni baseline su **3,57/10**. Mali utility scope i dobre caller-level transakcije/redakcije ne uklanjaju pet P1 centralnih invarianta.

## 19. Fazni plan

### Faza 0 — safety net

Missing/null/empty/array/path corpus, recorder mismatch, redaction, transaction rollback, Prisma list/pagination, actor lifecycle, tamper i oversized/deep input testovi.

### Faza 1 — versionirani diff ugovor

JSON Pointer + add/remove/replace, container semantics, version field, strict runtime parser i canonical complexity limits.

### Faza 2 — transaction i recorder invarianti

Branded transaction command, required reason/action/entity checks, request/causation IDs i DB constraints.

### Faza 3 — privacy i actor model

Per-entity snapshot allowlist, secret/PII redaction, payload minimization i immutable actor snapshot.

### Faza 4 — read, integrity i retention

Authorized cursor API, date/scope filters, deterministic order, append-only/tamper verification, retention/legal hold i storage metrics.

### Faza 5 — finalni gate

Repository-wide mutation coverage matrica i svi unit/integration/security/privacy testovi zeleni na finalnom SHA-u.

## 20. Acceptance i presuda

1. Missing, null, empty object/array i delete/add imaju različit i tačan diff.
2. Path format nema kolizije za dotted/numeric/array segmente.
3. Recorder odbija blank reason, unknown action i entity/resource mismatch.
4. Secret/PII polja ne mogu ući bez explicit allowlist/redaction politike.
5. Business mutation i change-log row commitaju atomski.
6. Actor attribution preživljava rename/delete uz privacy policy.
7. History read je authorized, scope-aware, paginiran i version-validated.
8. Change log je jasno UX history ili ima stvarnu tamper-evident compliance zaštitu.
9. Retention/legal hold i storage budget su izvršni.
10. Mutation coverage i proširena test matrica prolaze.

Modul je široko korišten, ali centralni diff trenutno ne razlikuje nekoliko osnovnih JSON promjena, a correctness/redaction/transaction discipline prebacuje na desetine callera. Za history subsystem to je prenizak nivo centralnih garancija. Iskren baseline je **3,57/10**.
