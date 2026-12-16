---
title: Uloge i permisije (RBAC)
slug: uloge-i-permisije
module: M4
part: administrator
audience: [Administrator, SUPER_ADMIN]
roles: [ADMIN, SUPER_ADMIN]
order: 50
tags: [rbac, uloge, permisije, scope, read-only, preview]
---
# Uloge i permisije (RBAC)

> **Namjena:** stranica objašnjava kako sistem odlučuje šta korisnik smije: koje role postoje, šta su
> permisije, kako se mijenja mapping rola → permisije i šta radi **read-only režim**. Ekran **Permisije**
> dostupan je samo **SUPER_ADMIN** nalogu.

## Čemu služi ovaj modul

Sistem ima dva sloja dozvola:

1. **Rolu** (USER, AGENT, ADMIN, SUPER_ADMIN i paketske role kao `ASSET_MANAGER`, `PROBLEM_MANAGER`,
   `CHANGE_MANAGER`) — ona daje osnovni pristup ekranima i meniju.
2. **Permisiju** — pojedinačnu dozvolu za akciju (npr. `group.manage`, `settings.write`, `routing.write`,
   `ticket.merge`, `audit.export`). U sistemu postoji **63** permisije, a ekran Permisije ih prikazuje
   grupisane po kategorijama (Tiketi, Servisi, Usmjeravanje, Grupe, SLA, Postavke, Integracije, Audit,
   Izvještaji, Nadzor, Povjerljivo, Baza znanja, Edge, Privatnost, Imovina).

Osim role i permisije, svaka dodjela može imati **OU scope** (organizacionu jedinicu) i **service scope**
(servis). Pravilo: *permisija ne otključava podatke van svog scope-a*.

### Više permisija u jednoj serverskoj provjeri

Za backend rute, `@RequirePermissions(a, b)` zadržava **bilo-koja (OR)** semantiku: dovoljna je jedna od
navedenih permisija. Ako ruta treba **sve (AND)**, koristi se eksplicitni `@RequireAllPermissions(a, b)`.
Postojeće ponašanje je kompatibilno; na primjer, kombinovani izvoz izvještaja i audit-a i dalje koristi OR.

## Kome je namijenjen

- **SUPER_ADMIN** — jedini može otvoriti ekran **Permisije** i mijenjati mapping rola → permisije.
- **ADMIN** — koristi role i permisije koje mu je SuperAdmin dodijelio; ne može ih mijenjati.
- **Svi korisnici** — preko sesije (`/auth/session`) aplikacija dobija listu svojih rola i permisija i po tome
  prikazuje ili skriva dugmad; server uvijek provjerava ponovo.

## Kako doći

1. Prijavite se kao **SUPER_ADMIN**.
2. Otvorite **Administracija** (`/admin`) → tab **Permisije**
   (direktna putanja `/permissions`).
3. Ako niste SuperAdmin, prikazuje se poruka *„Samo SuperAdmin može uređivati permisije uloga.“*

## Korak po korak

### Promjena permisija jedne role

1. Na ekranu **Permisije uloga** izaberite rolu u padajućoj listi **Odaberi ulogu** (uz naziv role piše i broj
   permisija koje trenutno ima).
2. U katalogu **Permisije po ulozi** uključite/isključite permisije; katalog je grupisan po kategorijama.
3. Kliknite **Pregled uticaja**. Prikazuje se **Pregled uticaja** s brojem pogođenih **osoba**, koliko je
   permisija dodano/uklonjeno i uzorkom korisnika s promjenom odluke (`prije → poslije`). Ako neko ima istu rolu u
   više organizacionih jedinica ili servisa, broji se **jednom** kao osoba, a red ispod kaže koliko dodjela stoji
   iza tog broja (npr. „3 dodjele za 1 različitog korisnika").
4. Ako je pregled očekivan, upišite **Razlog promjene** (obavezno, do 500 znakova) i kliknite
   **Potvrdi i sačuvaj**; dugme **Odustani** zatvara pregled bez izmjene. Bez razloga dugme ostaje neaktivno.
5. Promjena važi za **sve korisnike s tom rolom** i keš dozvola im se invalidira odmah; svaka promjena ulazi u
   audit log s listom dodanih/uklonjenih permisija (diff), upisanim razlogom i vremenom pregleda.

**Važno:** ako želite da promjena važi samo za jednu OU ili servis, to se ne radi ovdje — radi se kroz
**dodjelu role korisniku** s OU/service scope-om (Administracija → tab **Korisnici** → **Dodijeli rolu**).

**Pregled vrijedi 15 minuta, samo za pregledani skup i samo jednom.** Server uz pregled izdaje potvrdu (token)
vezanu za rolu, tačan skup permisija, osobu koja je pregledala i stanje role u trenutku pregleda. Ako se izbor
permisija promijeni, pregled se zatvara i mora se pokrenuti ponovo; ako se potvrdi zastario ili tuđi pregled,
server odbija upis uz `PREVIEW_STALE` (HTTP 409), a upis bez pregleda uz `PREVIEW_REQUIRED` (HTTP 409). Ista
potvrda se ne može iskoristiti dvaput: ponovljeni upis (dvoklik, ponovni zahtjev, druga kartica) biva odbijen uz
`PREVIEW_CONSUMED` (HTTP 409), pa i tada treba pokrenuti novi pregled.

### Dodjela role s OU/service scope-om

1. Tab **Korisnici** → **Upravljaj ulogama** kod korisnika.
2. Izaberite **Odaberi ulogu**, **Scope organizacione jedinice** (ili **Bilo koja OJ**) i **Scope servisa**
   (ili **Bilo koji servis**).
3. **Dodijeli rolu**. Ako dodjela nema OU scope, prikazuje se upozorenje da ta dodjela neće dati pristup
   nijednom tiketu po OJ. Ako korisnik nije član nijedne grupe koja pokriva tu OJ, prikazuje se upozorenje s
   linkom na ekran **Grupe**.
4. Ulogu možete ukloniti dugmetom **Ukloni**; **SUPER_ADMIN** rolu može dodijeliti samo SuperAdmin.

Brisanje OJ iz ručnog kataloga uklanja i dodjele koje su scoped baš na tu OJ. Korisnički nalozi ostaju; odgovor
prikazuje broj uklonjenih dodjela, audit bilježi događaj, a sistem pokušava odmah invalidirati keš pogođenih
principal-a (greška u cacheu ne poništava već obrisanu OJ).

### Upravljanje grupama i OU scope

`group.manage` se provjerava prema OU-u grupe, a ne kao bezopsegovna globalna dozvola: kreiranje koristi OU iz
zahtjeva, dok detalji, izmjena, brisanje i članstvo prvo razrješavaju OU ciljne grupe. OU-scoped ADMIN može
vidjeti i upravljati samo grupama u dozvoljenom OU opsegu; za ostale uloge dozvola bez OU scope-a je eksplicitno
globalna. Lokalni SuperAdmin bypass je zaseban i auditira se. Isti uslov važi i za direktne API pozive.

SuperAdminov lokalni break-glass bypass se bilježi u audit logu s akterom, request ID-em, rutom, traženom
permisijom i ciljnim OU/resursom. Ako audit zapis nije dostupan, radnja se odbija prije izvršenja uz HTTP 503
(`AUTHORIZATION_AUDIT_UNAVAILABLE`).

### Read-only režim

- SuperAdmin može u postavkama uključiti read-only režim za module **admin**, **settings**, **routing**,
  **service_catalog**, **service_forms** i **sla**. Dok je režim aktivan, sve **izmene** (POST/PUT/PATCH/DELETE)
  na tim rutama se odbijaju uz grešku `READ_ONLY_MODE`, a čitanje i dalje radi.
- Izuzetak su akcije koje su po prirodi čitanje, iako koriste POST: **Probni prolaz** direktorija
  (`/directory-sync/read`) i validacija policy paketa (`/policy-packs/validate`).
- Role navedene u postavci `private.readOnlyMode.bypassRoles` (po defaultu **SUPER_ADMIN**) mogu i dalje
  mijenjati podatke.

## Polja, validacije i statusi

| Polje / radnja | Validacija / pravilo | Poruka ili efekat |
|---|---|---|
| Izbor role | mora postojati | bez odabrane role **Pregled uticaja** ne radi |
| Permisije | moraju biti poznati ključevi iz kataloga | nepoznat ključ → odbijeno (`INVALID_PERMISSION_KEY`, 404) |
| Pregled uticaja | prikazuje broj **različitih korisnika** (osoba, ne dodjela) uz broj dodjela kada se razlikuju, dodano/uklonjeno, **efekat po scopeu** (globalno / unutar OJ / unutar servisa) i do 3 uzorka — najviše jedan po osobi — sa scopeom u kojem je odluka donesena; izdaje potvrdu koja važi **15 minuta**, samo za pregledani skup i samo jednom | „Nema uzoraka promjene odluke za pogođene korisnike.“ |
| Razlog promjene | obavezan, do 500 znakova | bez razloga **Potvrdi i sačuvaj** je neaktivno, a server odbija upis |
| Potvrda | dugme postoji samo u pregledu i traži razlog | **Potvrdi i sačuvaj** / **Odustani** |
| Zastario ili tuđi pregled | potvrda istekla (15 min), promijenjen skup permisija, izmijenjeno stanje role od pregleda ili pregled drugog administratora | `409 PREVIEW_STALE` |
| Iskorišten pregled | ista potvrda je već jednom potvrđena (dvoklik ili ponovljeni zahtjev) | `409 PREVIEW_CONSUMED` |
| Upis bez pregleda | nema potvrde | `409 PREVIEW_REQUIRED` |
| SuperAdmin pristup | `isSuperAdmin` ili rola SUPER_ADMIN | „Potreban SuperAdmin pristup“, 403 na API-ju |
| SuperAdmin bypass | vrijedi samo za **lokalni** (break-glass) nalog | bilježi se u auditu; nedostupan audit odbija radnju uz `503 AUTHORIZATION_AUDIT_UNAVAILABLE`; nelokalni nosilac role je odbijen (`SUPER_ADMIN_NOT_LOCAL_ONLY`) |
| Scoped dodjela | ne zadovoljava provjeru bez OU scope-a | izuzetak je samo `oncall.read` |
| Read-only režim | aktivni modul + mutirajuća metoda | `403 READ_ONLY_MODE` |

## Česta pitanja i greške

- **„Zašto ADMIN ne vidi neku akciju iako ima rolu ADMIN?“** — Role i permisije su odvojeni. Rola otvara meni,
  a akcije traže permisiju. Provjerite u **Permisije** šta rola stvarno ima; meni se prilagođava sesiji.
- **„Nakon instalacije ADMIN ne može otvoriti Grupe/Postavke.“** — Na svježoj instalaciji role dobijaju svoje
  default permisije odmah (korak 4, *Početni podaci*). Ako je instalacija starija, default mapping nije bio
  upisan: SuperAdmin može sačuvati permisije na ekranu **Permisije**; ops može pregledati seed plan u odvojenom
  operator imageu: `OPS_TARGET_ENVIRONMENT=production ./ops/run-cli.sh seed-default-role-permissions`. Apply nije
  „ponavljanje dry-runa“: traži odobreni plan fingerprint, zasebnu target confirmation phrase, razlog i
  aktivnog admin operatora (detalji: `ops/run-cli.md`). Vidi *Poznata ograničenja*.
- **„Uklonio sam permisiju roli, a poslije je opet tu.“** — Seed default mappinga je **aditivan**: nikad ne
  briše, ali vraća ono što nedostaje. Ako permisija ne treba da se vrati, ne pokrećite seed; njegov preview
  ispisuje tačan plan bez upisa.
- **„Ne mogu sačuvati permisije.“** — Dugme **Potvrdi i sačuvaj** postoji samo nakon **Pregled uticaja** i traži
  upisan **Razlog promjene**; prvo pokrenite pregled i upišite razlog.
- **„Pregled uticaja je zastario.“** (`PREVIEW_STALE`) — pregled traje 15 minuta i vezan je za tačan skup
  permisija; pokrenite **Pregled uticaja** ponovo i odmah potvrdite.
- **„Taj pregled uticaja je već iskorišten.“** (`PREVIEW_CONSUMED`) — ista potvrda je već jednom upotrijebljena
  (dvoklik ili ponovljeni zahtjev); pokrenite **Pregled uticaja** ponovo pa potvrdite.
- **„Promjena nije vidljiva odmah.“** — Za nove zahtjeve je vidljiva odmah (keš nosioca role se invalidira);
  korisnik možda treba osvježiti stranicu da ponovo učita sesiju.
- **„SuperAdmin ne može da se prijavi posle promjene.“** — Provjerite da je SuperAdmin nalog **lokalan**
  (bez AD/Entra veze); nelokalni SuperAdmin se odbija namjerno.
- **„Zašto je akcija odbijena sa READ_ONLY_MODE?“** — Uključen je read-only režim za taj modul; isključite ga u
  postavkama ili se obratite SuperAdminu koji ima bypass.

## Poznata ograničenja

- Ekran **Permisije** dostupan je samo **SUPER_ADMIN** nalogu; ADMIN koristi dodijeljeni mapping, ali ga ne
  može mijenjati.
- Katalog trenutno ima **63 permisije** i raste s modulima. Za postojeću instalaciju nove/default dodjele treba
  eksplicitno primijeniti kroz mapping ili seed. Seed je aditivan i može vratiti grant koji je administrator ranije
  uklonio; prije CLI apply-a pregledajte plan kroz ops wrapper `seed-default-role-permissions`. Za target, plan
  fingerprint, dodatnu potvrdu i odobreni apply pogledajte `ops/run-cli.md`.

## Povezani moduli

- **Korisnici, organizacione jedinice i grupe** (`korisnici-oj-i-grupe.md`) — dodjela rola korisnicima i
  scope.
- **Prijava i MFA** (`prijava-i-mfa.md`) — break-glass priroda lokalnog SuperAdmin naloga.
- Administracija → **Postavke** (`private.readOnlyMode.*`, `private.auth.roleSource`) i **Ops** → audit log.

---

*Ažurirano: 2026-10-07 · Modul: RBAC (M4)*
