# W3.66 — `BA-config-versioning-14`: paket ima budžet po polju, ne samo po dokumentu

**Datum:** 2026-12-11
**Nalaz:** [`BA-config-versioning-14`](../audits/30-config-versioning.md#8-package-importexport-integritet) (parser nema granularne nested count/depth/size budžete, P2)
**Veze:** [`W3.65`](432-w365-ba-config-versioning-13-package-identity.md) (globalne strukturne granice i format 2), [`W3.33`](430-w333-ba-config-versioning-11-snapshot-rows-applied-or-refused.md) (ništa se ne primjenjuje tiho)

## 1. Defekt: granica je bila na dokumentu, a trošak je u poljima

`W3.65` je uveo `assertConfigPackageStructure()`: dubina **24**, **200 000** čvorova, **20 000** elemenata u nizu, **65 536** znakova u stringu. Time je uklonjen razred napada iz `-13` (5 MB `[[[[`), ali svaki od tih limita je bio **globalan** — dokument je mogao ostati unutar svih njih, a da ipak nosi:

1. **19 000 routing pravila** ili **20 000 verzija formi** — svako unutar granice niza, a plan rješavanja, validacijska lista i audit red rastu linearno s njima. Paket od 5 MB `{"slug":"a",…}` stavki prolazi strukturu, a uvoz pravi posao za minute.
2. **`content.settings` kao proizvoljan JSON.** `SettingValue` je `string | number | boolean`, ali parser je samo radio `setting as SettingValue`. Objekt, niz, beskonačnost i string od 60 KB ulazili su u snapshot i u provenance audit reda; registar takvu vrijednost nikad ne bi mogao primijeniti.
3. **`sla.calendars[].weeklyHours` i `forms.versions[].schema` kao `JsonValue`** — bez ijedne provjere. `weeklyHours` je objekt → niz → interval → `"HH:MM"`; schema je stablo polja. Oba su mogla nositi dubinu i širinu koju granica dokumenta propušta.
4. **Stringovi bez obzira na polje.** Ime servisa, `bodyBs` šablona i `description` playbooka imali su isti limit — 65 536 znakova. Tijelo šablona od 60 KB je „unutar granice" i istovremeno besmisleno.
5. **Tri ad-hoc broja razbacana po parseru** (tagovi ≤ 10 / ≤ 40 znakova, koraci 1–50) nisu bili dio nikakve tabele: nisu se mogli pročitati na jednom mjestu, ni uporediti sa izvoznikom, ni testirati kao ugovor.

## 2. Rješenje: tabela budžeta i budžetirane primitivke

Novi modul `config-package-budgets.ts` je **jedina** tabela limita. Parser je čita; nijedan broj ne stoji na mjestu poziva.

### 2.1 Kolekcije

| polje | budžet | zašto baš toliko |
| --- | --- | --- |
| `content.scopes` | 32 | registar danas deklariše šest oblasti |
| `content.settings` (unosi) | 2 000 | registar ima ~530 ključeva; duplo više je prostor za rast |
| `content.routing.rules` | 5 000 | svako pravilo je jedan red izvoza |
| `content.sla.calendars` | 500 | |
| `content.sla.calendars[].holidays` | 500 | deset godina praznika ≈ 150 |
| `content.sla.profiles` | 500 | |
| `content.sla.rules` | 5 000 | |
| `content.sla.escalations` | 2 000 | |
| `content.sla.priorityMatrix` | 25 | impact × urgency: danas 4 × 4, mjesta za peti nivo na obje ose |
| `content.catalog.services` | 5 000 | |
| `content.forms.versions` | 5 000 | |
| `content.templates.responseTemplates` | 2 000 | |
| `content.templates.playbooks` | 2 000 | |
| `scope` reference (po vrsti) | 500 | prirodni ključevi na koje je šablon/playbook vezan |
| `steps` playbooka | 50 | isto što i domena odbija |
| `tags` šablona / dužina taga | 10 / 40 | preuzeto iz starog ad-hoc pravila, sada u tabeli |

### 2.2 Stringovi, po vrsti polja

| klasa polja | budžet |
| --- | --- |
| imena, naslovi, slugovi, kategorije, lifecycle/availability/classification, statusi, `kind` | 200 |
| `timezone` | 64 |
| prirodni ključevi (`key`, `group`, `service`, `calendar`, `profile`, `orgUnit`, `slug`, reference) | 400 |
| `description` | 2 000 |
| `bodyBs`, `bodyEn`, `instructions` | 20 000 |
| ključ postavke | 200 |
| vrijednost postavke (string) | 4 000 |
| datum praznika / ime praznika | 32 / 200 |
| `stepKey` | 64 |

### 2.3 Ugniježđeni JSON: dubina, čvorovi, string, ključevi

| polje | dubina | čvorovi | string | ključeva u objektu |
| --- | --- | --- | --- | --- |
| `sla.calendars[].weeklyHours` | 3 | 200 | 16 | — |
| `forms.versions[].schema` | 12 | 2 000 | 8 192 | 100 |

Dubina 3 za `weeklyHours` je tačno oblik izvoznika: objekt → niz dana → interval → `"HH:MM"`. Schema od 12 nivoa pokriva i najdublje grananje formi (sekcije → polja → uslovi → opcije), a 2 000 čvorova je stotinjak polja.

### 2.4 Postavke se provjeravaju po obliku, ne po castovanju

`parseSettings()` sada traži: ključ po `^(private|public)\.[A-Za-z0-9_-]+(\.[A-Za-z0-9_-]+)*$` i ≤ 200 znakova, vrijednost `string | number | boolean` (konačan broj), string ≤ 4 000. Segmenti dopuštaju `_` i `-` iako ih nijedan ključ danas ne koristi — paket iz novije verzije ne smije biti odbijen zbog nove riječi u ključu.

### 2.5 Odbijanje imenuje polje i budžet

`ConfigPackageFormatError` nosi `reason`, pa API vraća `CONFIG_PACKAGE_INVALID` sa porukom koja kaže **šta** je prekoračeno:

```
Invalid config package at content.routing.rules: more than 5000 entries
Invalid config package at content.forms.versions[3].schema: deeper than 12 levels
Invalid config package at content.settings.public.branding.portalName: longer than 4000 characters
```

Globalne granice iz `W3.65` ostaju kao vanjska ograda i dalje se provjeravaju **prije** parsiranja: budžet po polju ne zamjenjuje strukturni hod, nego ga dopunjuje.

### 2.6 Zašto `weeklyHours` ne zove `parseWeeklyHours()`

`W3.65`-ova napomena da je `parseWeeklyHours` kandidat za reuse nije iskorištena namjerno: ta funkcija je **semantička** (traži barem jedan radni interval, `HH:MM` format, najviše 4 intervala dnevno, bez preklapanja) i baca `SlaError`. Parser paketa mora prihvatiti `weeklyHours: null` i mora odbiti *preveliko*, a ne *neispravno* — semantiku i dalje radi `validate-sla-snapshot.ts` pri aktivaciji, gdje `parseWeeklyHours` već stoji. Dupli limiti bi dali dva različita koda za istu grešku.

## 3. Dokaz

| nivo | fajl | šta pokriva |
| --- | --- | --- |
| unit | `config-package-budgets.spec.ts` (11) | realan paket prolazi; svaki budžet je pozitivan cijeli broj i iznad stvarnog instalacionog opsega; prekoračenje kolekcije (routing, forme, settings, scopes) imenuje polje i broj; predugačak string u polju koje ga nosi (tijelo šablona, slug, timezone); `weeklyHours` dubina i string; schema dubina, širina i granični slučaj koji **prolazi** (per-field, ne globalno); postavke (objekt odbijen, ključ van gramatike odbijen, predugačak string odbijen, broj/boolean prihvaćeni); koraci i tagovi kroz tabelu |
| unit | `parse-config-package-bounds.spec.ts` (11, nepromijenjen) | globalne granice i dalje rade i dalje padaju kao `CONFIG_PACKAGE_INVALID` |
| unit | `config-package.spec.ts`, `config-package-import-guard.spec.ts`, `config-package-import-policy.spec.ts`, `config-package-export-step-up.spec.ts` | bez regresije: postojeći paketi, guard, politika, step-up |
| integracija | `config-package-import.integration.spec.ts` (3) | stvarna PostgreSQL transakcija i dalje prolazi sa budžetiranim parserom |

Ukupno u modulu: **8 suite / 75 testa prolazi** (3 preskočena su PostgreSQL-only u ovom okruženju). Širi krug `config-versioning + settings + sla`: **119 suite / 572 testa**.

**Migracija: nema.** `-14` je čisto parsiranje; `expectedSchemaMigration` ostaje na `20271210100000_w365_package_import_ledger`, pa deploy ne čeka novu migraciju.

**Bez regresije ugovora:** format 2, potpisni prsten, anti-replay ledger, politika izvora/starosti i step-up ostaju netaknuti. Izvoznik i dalje proizvodi pakete daleko ispod svakog budžeta (najveći poznati ~200 KB / nekoliko stotina referenci), pa nijedan legitiman paket ne postaje neupotrebljiv.

## 4. Šta ostaje otvoreno

- **`-15`** (nepaginirani list/get/diff i snapshot bez size/hash/corruption budžeta) — budžeti iz ovog paketa ograničavaju **ulaz**, ne veličinu reda u bazi ni odgovor na `GET`.
- **`-16`** (retention `importMeta`/change-log/ConfigVersion duplikacije) — manji paket sada znači manji `importMeta`, ali retention matrica nije uvedena.
- **`weeklyHours` semantika u plan-fazi**: parser odbija samo veličinu; devet intervala u danu prolazi plan i pada tek na aktivaciji (`validate-sla-snapshot`). To je postojeće ponašanje i namjerno ostavljeno — plan je pregled, aktivacija je odluka.
