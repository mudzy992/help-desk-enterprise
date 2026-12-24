# W9.0 — plan izvršenja Vala 9

**Svrha:** uspostaviti obavezujući plan s vlasnikom, opsegom, zavisnostima i dokazima prije otvaranja bilo kojeg paketa `W9.x`. Ovo je planski paket; ne zatvara BA nalaze niti odobrava migraciju ili promjenu produkcijskog okruženja.

## Opseg i vlasnik

- Izvor podataka: `docs/backend/backend-findings-plan.json`; ukupno **71 BA ID** u Valu 9 i četiri audit jedinice.
- **1/71 već zatvoren:** `BA-docs-01` (P1), ranije zatvoren u W2.7. Historijski ID ostaje u popisu Vala 9; ne dodjeljuje mu se ponovni paket ni novi broj.
- **70 otvorenih**: **13 P1 / 39 P2 / 18 P3**. Novi paketni niz zato ima `W9.1`–`W9.70`, bez rupe.
- **Odgovorni vlasnik za W9.0 i cijeli val:** WS-G — izvršna platforma / Platform-SRE. To je vlasnik naveden u postojećem planu; W9.0 ne dodjeljuje novog pojedinačnog vlasnika niti mijenja generisano polje `owner`.
- **Pomoćni vlasnici prema nepromjenjivim pravilima:** WS-B (Prisma, baze podataka te sheme i transakcije); WS-D (radnik, raspoređivač, red, isporuka i pražnjenje); WS-C (postavke/konfiguracija/audit/integritet evidencije promjena); WS-E (tajne, privatnost, SSRF/izlazni promet i redakcija); WS-H (osiguranje kvaliteta pozadinskog sistema i platforme — matrice testiranja, privremeno integracijsko okruženje i sljedivost). Vlasnik modula pregleda poslovni, korisnički interfejsni i API ugovor; WS-G ostaje odgovoran za prihvatanje izvršnog okruženja kroz module.

## Zavisnosti W1–W3 prije izvršavanja

Valovi 1–3 predstavljaju postojeću osnovu; paketi W9 ne smiju praviti lokalne kopije zajedničkih komponenti.

| Izvor | W9 koristi / ugovor koji mora ostati stabilan | W9 paketi koji ga troše |
|---|---|---|
| Val 1 — izvršna platforma | `BA-xcut-11` vremensko ograničenje i mjerenje skupa veza; `-12` ugovor spremnosti, sheme, upisa i redova; `-15` ponovno povezivanje Redisa, rad bez veze i prostor ključeva; `-16` komunikacija u stvarnom vremenu među instancama; `-19` povezivanje globalnih pravila; `-21` ograničenje raznovrsnosti mjernih oznaka i prenošenje traga; `-22` globalno ograničenje učestalosti zahtjeva; `-27` životni ciklus gašenja; `-28` trajni zapisi zahtjeva; `-32` zajednički Prisma klijent za početne podatke. Provjere zdravlja i operativnog stanja moraju koristiti kanonske ugovore za bazu/Redis, mjerne pokazatelje, životni ciklus i povezivanje. | Zdravlje 01–14; vidljivost sistema 01–18; operativno zdravlje 01–24; dokumentacija 02–15 gdje se primjenjuju ove granice. |
| Val 2 — identitet i pristup | Kanonski ugovori za aktera, dozvole/opseg, sesiju/opoziv i dodatnu provjeru identiteta (naročito prijava i kontrola pristupa, RBAC, korisnici i sigurnosni paketi). Krajnje tačke za provjeru zdravlja ostaju anonimne i vraćaju samo minimalni status; operativna kontrolna ploča, acknowledge/silence/DLQ, paket za podršku i dokumentaciju/pretragu enforceaju iste kanonske provjere pristupa i opsega te dodatnu provjeru privilegija gdje to zahtijeva osjetljivost. | Operativno zdravlje 07, 17, 21, 23, 24; vidljivost sistema 03, 04, 07, 08; dokumentacija 02, 08–10, 15. |
| Val 3 — integritet, privatnost i konfiguracija | Trajni ugovori o auditu/evidenciji promjena i redakciji; snimak postavki/konfiguracije vezan za reviziju; rukovanje tajnama; ograničenja privatnosti, zadržavanja i izvoza. Paket podrške, konfiguracija/isporuka upozorenja, uklanjanje historijskih zapisa, prikaz grešaka na kontrolnoj ploči i dokumentacijski artefakt ne smiju zaobići ove komponente niti izložiti sirove tajne ili lične podatke. | Vidljivost sistema 03–11; operativno zdravlje 07–10, 15–18, 22–24; dokumentacija 05, 08–10, 15. |

**Provjera prije svakog W9.x paketa:** prije testa provjeriti stvarno stanje zavisnog BA ID-a u generisanom planu i njegov izvorni audit. Ako je preduvjet otvoren, ne uvoditi novu, lokalnu zamjensku komponentu: zabilježiti blokadu i sačekati njegovu zatvorenu/odobrenu granicu. Ovaj W9.0 ne odobrava nijednu otvorenu odluku o migraciji ili vlasništvu; paketi koji zahtijevaju migraciju sheme, ključ kojim se upravlja centralno, zadržavanje/pravnu zabranu brisanja, vanjskog primaoca, SIEM/SMTP/Teams krajnju tačku ili ciljno okruženje moraju prije tog paketa tražiti vlasničku odluku prema §11.

## Obavezni redoslijed i jedinstvene oznake

Redoslijed modula slijedi §7 plana izvršenja: **39 — provjera zdravlja → 40 — vidljivost sistema → 41 — operativno zdravlje → 42 — dokumentacija**. Unutar svakog modula su prvo svi P1, zatim P2 pa P3; unutar istog nivoa ozbiljnosti BA ID raste. `BA-docs-01` je zatvoren i izostavljen iz nove numeracije.

| Paketi | Modul / prioritet | Tačni BA ID-evi |
|---|---|---|
| `W9.1` | 39 — provjera zdravlja, P1 | `BA-health-01` |
| `W9.2`–`W9.10` | 39 — provjera zdravlja, P2 | `BA-health-02`–`BA-health-10` |
| `W9.11`–`W9.14` | 39 — provjera zdravlja, P3 | `BA-health-11`–`BA-health-14` |
| `W9.15`–`W9.18` | 40 — vidljivost sistema, P1 | `BA-obs-01`–`BA-obs-04` |
| `W9.19`–`W9.28` | 40 — vidljivost sistema, P2 | `BA-obs-05`–`BA-obs-14` |
| `W9.29`–`W9.32` | 40 — vidljivost sistema, P3 | `BA-obs-15`–`BA-obs-18` |
| `W9.33`–`W9.39` | 41 — operativno zdravlje, P1 | `BA-ops-01`–`BA-ops-07` |
| `W9.40`–`W9.51` | 41 — operativno zdravlje, P2 | `BA-ops-08`–`BA-ops-19` |
| `W9.52`–`W9.56` | 41 — operativno zdravlje, P3 | `BA-ops-20`–`BA-ops-24` |
| `W9.57` | 42 — dokumentacija, P1 | `BA-docs-02` (`BA-docs-01` je ranije zatvoren u W2.7) |
| `W9.58`–`W9.65` | 42 — dokumentacija, P2 | `BA-docs-03`–`BA-docs-10` |
| `W9.66`–`W9.70` | 42 — dokumentacija, P3 | `BA-docs-11`–`BA-docs-15` |

Nijedan broj paketa nije unaprijed rezervisan, ponovljen ili pomjeren. W9.0 je planski paket i nema vlastiti BA ID; njegov sadržaj čine ova tačna mapa te ugovori o vlasniku, zavisnostima i dokazima. Prvi implementacijski paket je W9.1.

## Obavezni dokazi za svaki nalaz

U nastavku je naveden minimalni ciljano usmjeren dokaz koji treba navesti u implementacijskoj bilješci nalaza. Dodati stvarne integracijske ili ugovorne testove kada putanja koda koristi odgovarajući vanjski sistem. Test se ne smije označiti izvršenim dok ga ne potvrde CI zapis ili artefakt. Za svaki paket obavezni su: test koji pada prije izmjene i prolazi nakon nje; odgovarajuća integracija s bazom podataka, Redisom, redom ili datotečnim sistemom; E2E test vidljivog toka ako se mijenja ponašanje korisničkog interfejsa ili API-ja; `nest build`, `eslint --max-warnings=0`, `wiring:check` i `audit:traceability`; CI ID-jevi PR-a i mjerenja performansi; te odsustvo sirovih osjetljivih podataka u zapisima i mjernim pokazateljima.

| BA ID-jevi | Obavezni dokaz |
|---|---|
| `BA-health-01` | Test s bazom podataka i Redisom potvrđuje otkazivanje po isteku roka; ponovljene provjere ne gomilaju klijente ni naredbe; integracija obuhvata prekid rada i oporavak. |
| `BA-health-02` | Deterministički test provjere koja ostaje na čekanju preko isteka predmemorije potvrđuje da nema preklapanja pozadinskih operacija i da se rad nastavlja nakon završetka ili otkazivanja. |
| `BA-health-03` | Testovi graničnih slučajeva sa satom i vremenskom oznakom iz budućnosti potvrđuju da neispravan ili budući signal radnika ne može biti proglašen zdravim. |
| `BA-health-04` | Zajednički ugovor o konfigurisanom pragu zastarjelosti testira se na krajnjoj tački i u CLI-ju radnika, uključujući granične vrijednosti. |
| `BA-health-05` | Test kontrolera i pokretanja potvrđuje da je signal radnika dostupan tokom početnog podešavanja i prekida baze, bez curenja zavisnosti. |
| `BA-health-06` | Test sa stvarnim PostgreSQL-om provjerava migraciju, kompatibilnost sheme i potrebnu aplikacijsku mogućnost; zastarjela ili nedostajuća shema mora bezbjedno oboriti spremnost. |
| `BA-health-07` | Integracijski test sa stvarnim Redisom provjerava upis, rok važenja, čitanje, brisanje i potrebnu mogućnost reda/objave-pretplate; obuhvata čišćenje i izolaciju prostora ključeva. |
| `BA-health-08` | Testovi životnog ciklusa kroz pokretanje i gašenje Nest aplikacije provjeravaju stanje spremnosti i pražnjenja. |
| `BA-health-09` | Ugovor HTTP-a, ograničenja učestalosti i rubne zaštite; test opterećenja s ograničenim resursima; provjera čuvara i povezivanja anonimnih ruta. |
| `BA-health-10` | Skup testova kontrolera, privremenog PostgreSQL-a i Redisa provjerava otkazivanje, curenje resursa i ugovor o stanju pri isporuci. |
| `BA-health-11` | Provjere zaglavlja odgovora za svaku rutu zdravlja, uključujući odgovore na greške. |
| `BA-health-12` | Testovi vraćanja sata unazad i ograničenog pomaka replika koriste deterministički izvor sata i slučajnosti. |
| `BA-health-13` | Testovi prikaza odgovora skrivaju tačnu starost signala radnika i razlikuju nedostupnost od odsutnog ili zastarjelog stanja, bez internih sirovih podataka. |
| `BA-health-14` | Testovi mjernih pokazatelja i zapisa provjeravaju ograničenu kategoriju greške, trajanje, predmemoriju i otkazivanje, kao i brojčanu raznovrsnost oznaka i redakciju. |
| `BA-obs-01` | Veliki probni skup za paket podrške potvrđuje ograničenu potrošnju memorije, potpuno i dosljedno generisanje izlaza. |
| `BA-obs-02` | Paralelni zahtjevi provjeravaju ograničenja prijema, učestalosti, veličine i trajanja; zahtjevi iznad limita moraju završiti bez rasta potrošnje resursa. |
| `BA-obs-03` | Testovi s tajnama i ličnim podacima kao mamcima potvrđuju redakciju zapisa, zahtjeva i izvoza audita prije serijalizacije. |
| `BA-obs-04` | Testovi pravila izvoza za privilegovane korisnike obuhvataju ponovnu provjeru identiteta, razlog, odobrenje, opseg i istek; izmijenjeni administratorski tok prolazi E2E test. |
| `BA-obs-05` | Testovi dozvoljenih postavki i mamaca za tajne odbacuju neodobrene postavke i poslovne podatke. |
| `BA-obs-06` | Ograničenja i sažetak integriteta izvoza audita provjeravaju se nad stvarnim zapisima, filtrima datuma/opsega i graničnim limitima. |
| `BA-obs-07` | Testovi trajnog životnog ciklusa audita obuhvataju uspješne, neuspješne, prekinute i preuzete izvoze. |
| `BA-obs-08` | Testovi HTTP-a i API-ja potvrđuju da GET/prefetch ne pokreće skupu osjetljivu promjenu; provjeravaju granicu CSRF/autorizacije i E2E ako se mijenja interfejs. |
| `BA-obs-09` | Granični testovi maksimalnog zadržavanja i nedavnog vremenskog prozora te efektivne politike zadržavanja u bazi i zahtjevima. |
| `BA-obs-10` | Test s dvije PostgreSQL veze potvrđuje da izvoz čita jednu dosljednu reviziju konfiguracije tokom istovremenog upisa. |
| `BA-obs-11` | Ugovorni test artefakta provjerava veličinu, sažetak, potpis, šifriranje i upravljani istek/opoziv za svaki dio; uključuje negativne testove izmjene. |
| `BA-obs-12` | Testovi prikupljanja tipiziranih mjernih pokazatelja petlje događaja i WebSocket-a provjeravaju stabilne oznake, odsustvo zamjene zapisima i ograničen broj serija. |
| `BA-obs-13` | Integracijski test radnika potvrđuje aktivaciju nadzora i oporavak WebSocket izvještavača nakon zastoja petlje događaja. |
| `BA-obs-14` | Matrica testova servisa, kontrolera, opterećenja, istovremenosti, redakcije i neuspjelog izvoza; svi blokirani skupovi moraju se moći prevesti i proći. |
| `BA-obs-15` | Testovi odbijanja prevelikih i predubokih poruka te determinističkog trajanja i zadržavanja međuspremnika. |
| `BA-obs-16` | Matrica zapisivača koji izaziva grešku i neispravnih opcija potvrđuje izolaciju povratnih poziva i strogu provjeru vrijednosti. |
| `BA-obs-17` | Integracija dvije WebSocket instance razlikuje lokalni broj od ukupnog broja u klasteru i nedostupnog stanja; provjerava semantiku i brojčanu raznovrsnost oznaka. |
| `BA-obs-18` | Izgradnja bez mreže s generisanim Prisma klijentom te prevođenje i uspješno izvršavanje svih ranije blokiranih skupova observability testova. |
| `BA-ops-01` | Test otkazivanja vremenskog ograničenja sa stvarnim PostgreSQL-om, Redisom i BullMQ-om potvrđuje da nema zaglavljenih operacija i da je oporavak ograničen. |
| `BA-ops-02` | Test pada procesa nakon preuzimanja zadatka i ponovnog pokretanja potvrđuje da se početno upozorenje ponavlja i isporučuje, bez tihog gubitka. |
| `BA-ops-03` | Integracija stanja i ponovnih pokušaja po kanalu potvrđuje da uspjeh jednog kanala ne zatvara drugi kanal koji nije uspio. |
| `BA-ops-04` | Integracijski test s više od 50 primalaca potvrđuje potpunu, ograničenu isporuku i izričito izvještavanje o pokrivenosti. |
| `BA-ops-05` | Test ponovnog pokretanja i dvije instance potvrđuje trajnu i jedinstvenu deduplikaciju te životni ciklus rezervnog upozorenja. |
| `BA-ops-06` | Testni skup za SSRF obuhvata dozvoljene DNS/IP adrese, privatne i rezervisane raspone, preusmjeravanja i DNS ponovno vezivanje; zabranjeni izlazni pozivi ostaju blokirani. |
| `BA-ops-07` | Ubrizgavanje greške audita potvrđuje da se izmjena utišavanja/DLQ odbije ili vrati unazad prije promjene u Redisu. |
| `BA-ops-08` | Testovi trajnog utišavanja tokom prekida Redisa, pražnjenja/vraćanja i rada više izvršilaca. |
| `BA-ops-09` | Trajni dnevnik po primaocu i kanalu, zakup obrade/ponovni pokušaj i integracija djelimične isporuke s PostgreSQL-om. |
| `BA-ops-10` | Testovi prvog nenultog početnog stanja DLQ-a i zastarjelog/neusklađenog snimka potvrđuju da se upozorenje ne potiskuje. |
| `BA-ops-11` | Ubrizgavanje greške Redisa i djelimičnog skupa potvrđuje da se mjerni podaci zadrže ili se gubitak/umanjena funkcionalnost izričito zabilježi, a ne prešuti. |
| `BA-ops-12` | Test prostora ključeva s prefiksom u stvarnom Redisu za SCAN/MGET WebSocket signala rada, uz izolovano čišćenje. |
| `BA-ops-13` | Ubrizgana greška Redis SCAN-a daje nepoznato/umanjeno stanje, nikada lažno nulu ili ispravno stanje. |
| `BA-ops-14` | Matrica djelimičnih provjera potvrđuje očekivanu i opaženu pokrivenost redova te prikazane nedostatke. |
| `BA-ops-15` | Testovi ograničenja/sheme baze i istovremenih prelaza stanja za enum, veličinu/shema JSON-a i atomarno stanje upozorenja/isporuke (uz prethodno odobrenje migracije ako je potrebno). |
| `BA-ops-16` | Ugovor nepoznatog signala emituje upozorenje o degradaciji prikupljača; oporavak ga uklanja tek nakon provjere podataka. |
| `BA-ops-17` | Testovi kontrolne ploče prema dozvolama potvrđuju da se sirovi detalji `lastError`/poštanskog sandučića nikad ne serijalizuju. |
| `BA-ops-18` | Testovi greške brisanja/zadržavanja, audita i pravne zabrane brisanja/izvoznog kontrolnog zapisa; odluka vlasnika o roku zadržavanja mora prethoditi implementaciji. |
| `BA-ops-19` | Prevesti svih 12 skupova i izvršiti matricu pada, prelaska na rezervni sistem, više replika i prekida rada nad privremenim PostgreSQL/Redis/BullMQ okruženjem. |
| `BA-ops-20` | Jedinični testovi i prikupljanje mjernih pokazatelja potvrđuju p95/maksimum i semantiku prekinutih HTTP odgovora, uz ograničen broj oznaka. |
| `BA-ops-21` | Testovi manifesta dozvola i čuvara razlikuju mogućnost potvrde upozorenja od pregleda; E2E za vidljivu akciju. |
| `BA-ops-22` | Integracija postavki vezanih za reviziju i granični testovi neispravnih vrijednosti; bez tihog vraćanja na podrazumijevano. |
| `BA-ops-23` | Ugovorni testovi vlasništva/domene primaoca i pokazatelja skraćivanja/pokrivenosti, uključujući odbijanje neovlaštenog primaoca. |
| `BA-ops-24` | Testovi greške audita i idempotentnog slanja potvrđuju da audit prethodi vanjskom slanju; lažni transport potvrđuje da nema dvostrukog sporednog efekta. |
| `BA-docs-02` | Testovi jedinstvenosti i sheme manifesta potvrđuju da duplirani slug ne može spojiti javne metapodatke s ograničenim sadržajem. |
| `BA-docs-03` | Negativna matrica provjere manifesta u izvršavanju za uloge, dio, slug, putanju datoteke i potpunu shemu stranice. |
| `BA-docs-04` | Nedostajuća BS/EN datoteka artefakta obara učitavanje u cjelini; pokretanje i stanje preslikane dokumentacije nikad ne prijavljuju djelimično uspješno učitavanje. |
| `BA-docs-05` | Testovi izmjene i zastarjelosti artefakta za verziju, SHA izgradnje, sažetke/potpis po datoteci i API reviziju. |
| `BA-docs-06` | Testovi prolaska izvan korijenske putanje i izbora korijena odbijaju nevažeći slug prije pristupa datotečnom sistemu. |
| `BA-docs-07` | Veliki skupovi manifesta, stranica, prijevoda i ukupnih bajtova potvrđuju ograničeno vrijeme pokretanja i memoriju. |
| `BA-docs-08` | Testovi autorizacije prije pretrage/izvoda potvrđuju da ograničeni tekst ne utiče na vidljive rezultate, ocjenu ni isječke. |
| `BA-docs-09` | Testovi cijelog korpusa, ograničenja učestalosti i indeksa pretrage potvrđuju ograničenu indeksiranu pretragu s filtriranjem prema dozvolama. |
| `BA-docs-10` | Ugovorni testovi preglednika, CSP-a i sanitizacije za zlonamjeran Markdown i neusklađene verzije; nema izvršivog sadržaja. |
| `BA-docs-11` | Testovi jezičkog indeksa potvrđuju usklađenost BS/EN navigacije, pronalaska stranice i pretrage. |
| `BA-docs-12` | Test nedostajućeg/neučitanog prijevoda potvrđuje da se `englishTitle` ne prikazuje kao neželjena zamjena. |
| `BA-docs-13` | Test straničenja/API-ja potvrđuje da je `total` ukupan broj pogodaka prije izdvajanja stranice. |
| `BA-docs-14` | Strogi testovi DTO-a odbijaju djelimične cijele brojeve (`10junk`, decimale, prekoračenje) i nevažeće vrijednosti straničenja. |
| `BA-docs-15` | Odblokirati sva četiri skupa testova; testovi uloga po opsegu, sigurnosti manifesta, opterećenja i E2E-a u pregledniku moraju proći u odgovarajućem okruženju. |

## Kriteriji prihvatanja i završna provjera vala

1. Izvorni auditi, generisani plan i registar moraju prikazati istih 71 ID-ja; `BA-docs-01` ostaje ranije zatvoren i ne implementira se ponovo.
2. Svaki paket od `W9.1` do `W9.70` prihvata se zasebno; jedan implementacijski paket ne smije obuhvatiti više nalaza. Svih 70 otvorenih ID-jeva mora biti zatvoreno uz tačan dokaz koda, testova i CI-ja.
3. Kontrolna tačka vala iz §10: auditi `39–42` **71/71**; dokaz operativnog uputstva za upozorenje i oporavak te dokaz rada više instanci (ili izričito dokumentovana tehnička granica) moraju proći. Preskočena ili neizvršena provjera ne računa se kao uspješno prihvatanje.
4. Pri zatvaranju svakog paketa pokrenuti provjere sljedivosti i dokumentacije. Pri zatvaranju vala pokrenuti cijeli Jest/CI pozadinskog sistema, stvarnu integraciju PostgreSQL-a i Redisa, E2E testove izmijenjenih korisničkih tokova te vježbu oporavka upozorenja i rada više instanci. ID-jeve pokretanja i eventualni prekid testnog okruženja prikazati odvojeno od rezultata testiranja proizvoda.
5. `W9.0` ne daje opšte odobrenje za migraciju, zadržavanje podataka, upravljanje ključevima ili vanjske krajnje tačke. Potrebna odobrenja vlasnika iz §11 evidentiraju se prije početka konkretnog paketa koji ih zahtijeva.

## Napomena o izvršenju W9.1 — BA-health-01 (2026-10-29)

- Implementacija je opisana u [496 — W9.1](496-w91-ba-health-01-probe-cancellation.md). `withTimeout` prosljeđuje `AbortSignal`; DB readiness/write koriste PostgreSQL `statement_timeout=1000ms`, Prisma `maxWait=500ms` i transaction timeout `1250ms` (ukupno najviše 1750ms prije cleanup margine, ispod spoljnog roka od 2000ms). Redis `PING`, heartbeat i BullMQ readiness rade na isključivoj per-probe vezi koja se zatvara na abort; BullMQ zadržava kanonski queue prefix, a stabilni process-local `jobId` ograničava duplikate nakon izgubljene potvrde. `CachedProbe` nije mijenjan; `BA-health-02` ostaje za W9.2.
- Regresijski dokaz: uz regresijske testove iz ovog paketa i bazni `health-probes.ts` na `0df851c6e83f286d13780a5de56b7f426c4064b9`, rezultat je **11 prošlo / 3 palo / 14 ukupno**; testovi pokazuju da abort signal nije dostavljen i aktivni fake work nije ugašen. Nakon izmjene cijeli health modul: **5 suiteova / 34 testa prošla, 2 integracijska suitea / 6 testova preskočena**. Fokusirani unit skup: **4 suitea / 29 testova prošli**; integration-harness guard **30/30**.
- Lokalni gateovi: `nest build` prošao; `eslint --max-warnings=0` prošao sa **0 upozorenja**; `wiring:check` **99 controllera / 642 ruta**; nakon W9.1 zatvaranja `audit:traceability` **700/700, 483 zatvoreno / 217 otvoreno**.
- Real PostgreSQL `pg_sleep` timeout/recovery i Redis BLPOP cancel/recovery + BullMQ add/read/remove suiteovi su registrovani u isolated integration runneru. Lokalno **2 suitea / 6 testova skipped** zbog nedostajućih DB/Redis env varijabli; jedan raniji start završio je `ERR_INVALID_URL` jer `DATABASE_URL` nije postavljen. PR CI `51050901026` / job `157622720768` imao je **160/161 suite passed**, jedini pad je bio testna `Queue.getJob()` semantika (`undefined` vs `null`), ispravljena na `toBeUndefined()`. Retry `51056443190` / PG+Redis job `157641582802` je **success** (**161/161 registrirani suiteovi**, 28m49s), dokazavši PostgreSQL timeout/pool recovery i Redis cancellation/BullMQ cleanup. Historijski master `51017044206`: PG/Redis skipped; scheduled `50998340075`: dependency audit + E2E failed, log download EOF/uzrok nepotvrđen.
- Nema promjene UI/response contracta, pa zaseban E2E `workflow_dispatch` nije primjenjiv; PR CI retry `51056443190` izvršio je `E2E critical flows` job `157645411332`: **28/28 passed, 0 failed/flaky/skipped**. Završni shared-stack health watchdog imao je 2/39 timeouta, bez testnog pada. `E2E install wizard` `157645414978` je `skipped`; puni E2E ostaje W9.0 završni gate. Perf/k6 retry `51056443185`, job `157641379727`, prošao. Svi prvi pokušaji, skips i CI ID-jevi su u paketu 496 i ledgeru.

**Historijski status nakon W9.8 closeouta:** W9.0 ostaje važeći redoslijed i dokazni ugovor; W9.1 (`BA-health-01`), W9.2 (`BA-health-02`) i W9.3 (`BA-health-03`) zatvoreni su nakon zelenih PR CI gateova. W9.2 CI `51087093920` prošao je s PostgreSQL + Redis integration i E2E critical flows; detalji su u [497 — W9.2](497-w92-ba-health-02-cached-probe-single-flight.md). W9.3 je zatvoren na SHA `0e4dffc` nakon PR CI `51140443049` i Perf `51140442953`; post-closeout CI `51146879757` i Perf `51146879750` su također zeleni. PR #235 je mergean u `master` kao `693e6dac8d8cdcda522e05b76be6c6b6b9b84f8d`; merge nije deployment dokaz. Detalji su u [497 — W9.2](497-w92-ba-health-02-cached-probe-single-flight.md), [498 — W9.3](498-w93-ba-health-03-future-heartbeat-rejection.md) i Fazi 0 u [historiji §2.7](../EXECUTION-PLAN-HISTORY.md#27-faza-0--baseline-prije-w93). PR #236 obuhvata W9.3 cadence-derived refactor i W9.4; CI `51188133934` na SHA-u `f499893` i Perf `51188133890` su green. Backend build/test, PG/Redis, frontend, container/supply-chain, Docs, E2E critical flows **28/28**, CI gate i Node engine assertions za CI/production image prošli su. W9.3 refactor je CI-verificiran, a `BA-health-04` zatvoren (W9.4). PR #236 je naknadno mergean kao `aa3197777e3b11a133bf7637715f470e0cfc8623`; post-merge CI `51280585865` prošao je, deployment za taj paket nije potvrđen. W9.5 (`BA-health-05`) je zatvoren: PR #237 CI `51292156480` (uključujući PostgreSQL/Redis integration) i Perf `51292156535` prošli su; PR je mergean kao `0a4ecff63c7945f50092c79856e60a3a9056df81`, a post-merge CI `51297702772` prošao je deploy wait i mapirani E2E critical flows. Detalji i ograničenja dokaza: [500 — W9.5](500-w95-ba-health-05-setup-gate-exemption.md). W9.6 (`BA-health-06`) je zatvoren nakon real PostgreSQL + Redis integration i PR CI `51322884835` (attempt 2), a PR #239 je mergean kao `f60b7bfc3f81c248ed3a182553cd1c0180504b1a` (detalji u [501](501-w96-ba-health-06-schema-readiness.md)). W9.7 (`BA-health-07`) je zatvoren nakon PR CI `51358424394` attempt 2, real PostgreSQL + Redis job `158693766131`, PR #240 merge `b283a1b9962ec4dae32a2c133253f747ec9685dc` i zelenog post-merge CI `51367328023`; [paket 502](502-w97-ba-health-07-redis-capability-matrix.md) ostaje pre-merge historijski snapshot. W9.8 (`BA-health-08`) je zatvoren nakon zelenog PR CI `51392950078` i Perf `51392950022` na PR head SHA `1606b6e44e5c08aa3322118bff46857220b6b91b`; PR #241 je mergean u `master` kao `163a31fe5c106a237e14084260b3434d8284f3e4`. Post-merge CI `51401285263` imao je E2E/CI-gate pad u attemptu 1 jer Playwright global setup nije dobio target attestation prije specova; attempt 2 na istom merge SHA-u prošao je 27 E2E testova, imao 1 flaky test oporavljen retryjem, i završio zelenim CI gateom. Post-merge PostgreSQL + Redis integration je skipped po push-event pravilu; PR integration job je passed. Detalji, svi skips, lokalni OOM limit i deployment granice su u [503](503-w98-ba-health-08-api-lifecycle-readiness.md); tada sljedeći je bio W9.9 (`BA-health-09`), još nije započet u W9.8 closeoutu.

**Trenutni status nakon W9.10 closeouta (2026-10-29):** W9.9 (`BA-health-09`) je zatvoren uz PR #242 CI `51460517619`, realni PostgreSQL + Redis job `159040720843`, Perf `51460517504`, merge `fbd767a1c612e2fd010fc31ff2e262f87420710d` i post-merge CI `51467132871` ([paket 504](504-w99-ba-health-09-anonymous-health-ingress-budget.md)). W9.10 (`BA-health-10`) je zatvoren uz PR #243 finalni CI `51576490038` attempt 2, stvarni PG+Redis job `159425776402` (**165/165**), Perf `51576490077`, merge `d4cb91099aaef81dc10a86e164db0a3d533923c9` i post-merge CI `51584474038` ([paket 505](505-w910-ba-health-10-controller-delivery-resource-leaks.md)). Post-merge PG+Redis posao je bio `skipped` po push-event pravilima; PR integration job je acceptance dokaz. Nema potvrđenog produkcijskog deploymenta. W9.1–W9.10 su zatvoreni po svojim paketnim CI gateovima; sljedeći je W9.11 (`BA-health-11`, P3), prema [trenutnom handoffu](../EXECUTION-PLAN-REMAINING.md).

## Napomena o izvršenju W9.5 — BA-health-05 (CI/Perf i post-merge deploy acceptance)

Kod izuzima tačan `GET /health/worker` prije čitanja setup stanja. Lokalni Nest HTTP/startup test prolazi kroz globalni `APP_GUARD` i provjerava sve tri health rute u dva odvojena stanja: uz nedovršen setup i dostupnu health DB sve vraćaju 200; tokom DB outagea liveness/worker vraćaju 200, a readiness vlastiti 503 uz `checks.database=fail` i zdravi Redis. Regresijski guard/exemption testovi su prvo pali na starom kodu; nakon izmjene fokusirani skup prolazi **6 suiteova / 34 testa**, a `src/app.module.spec.ts` startup/wiring suite prolazi **1 suite / 2 testa**. Backend build, puni ESLint (`--max-warnings=0`), `wiring:check`, traceability i Docs guard/tests bili su lokalno zeleni.

PR [#237](https://github.com/mudzy992/help-desk-enterprise/pull/237) head `373bac04fe591638b4a61a26b1bc546aa7bf548d` prošao je CI [`51292156480`](https://github.com/mudzy992/help-desk-enterprise/actions/runs/51292156480): backend build/test, stvarni PostgreSQL + Redis integration (**27m58s**), frontend, Docs guard, container/supply-chain, E2E critical flows i CI gate; Perf [`51292156535`](https://github.com/mudzy992/help-desk-enterprise/actions/runs/51292156535) također je success sa svim k6 CI pragovima `ok`. PR je mergean u `master` kao `0a4ecff63c7945f50092c79856e60a3a9056df81`. Post-merge master CI [`51297702772`](https://github.com/mudzy992/help-desk-enterprise/actions/runs/51297702772) je success; deploy wait za merge SHA i mapirani E2E critical flows (**11m15s**) prošli su. PG/Redis job na pushu u `master` bio je skipped po change-scopeu; stvarni integration dokaz je PR CI iznad. W9.5 status je zatvoren, a [paket 500](500-w95-ba-health-05-setup-gate-exemption.md) bilježi tačne granice dokaza.
