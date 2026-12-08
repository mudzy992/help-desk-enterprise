# W3.79 — `BA-clog-15`: matrica mutacija i dokaz da nijedna ne promakne

**Datum:** 2027-01-08
**Nalaz:** [`BA-clog-15`](../audits/43-change-log.md#18-findings-tablica) (nema repository-wide entity/action → mutation coverage dokaza, P2)
**Veze:** [`W3.16`](413-w316-ba-clog-05-change-log-transaction.md) (entity type → write site), [`W3.72`](440-w372-ba-clog-08-append-only-chain.md) (lanac), [`W3.76`](444-w376-ba-clog-12-change-log-retention.md) (retencija — jedini zakoniti brisač), [`W3.78`](446-w378-ba-clog-14-change-log-correlation.md) (korelacija)
**Migracija:** **ne** — paket ne dira šemu.

## 1. Pitanje koje W3.16 nije postavio

W3.16 je dokazao obrnut smjer: za svaki *entity type* postoji modul koji ga piše, taj modul postoji, zove `recordChangeLog` i radi unutar transakcije. To je pitanje **„da li je pisac ispravan"**.

Audit je pitao drugo: **„da li svaka mutacija logovane tabele uopšte dođe do pisca"**. Helper koji niko ne pozove ne ostavlja trag, i nijedan test pisca to ne primijeti — testira se funkcija koja se u produkciji ne izvršava. To je jedini način da change log tiho laže: ne pogrešnim sadržajem, nego nedostajućim redom.

Prvi prolaz kroz `backend/src` (2.677 fajlova, 1.001 call site) dao je **102 fajla** koji mijenjaju neku od logovanih tabela. Od toga **55** nije imalo change-log upis u istom fajlu. Sužavanje na modele koji odgovaraju tačno trinaest `changeLogEntityTypes` dalo je **34 fajla** — svaki od njih je morao dobiti odluku.

## 2. Zašto „grep po fajlu" nije dokaz

Najlakša verzija ovog paketa bila bi lista fajlova bez `recordChangeLog(`. Ona bi lagala u oba smjera:

- **lažne rupe**: `create-ticket.ts` ne piše red, ali ga piše `write-created-ticket-follow-up.ts` pozvan iz istog toka; `apply-bulk-status.ts` piše kroz `auditBulkTicketChange`, čije ime ne liči na `record*Change`;
- **lažna pokrivenost**: fajl koji u komentaru spomene `recordTicketChange` prošao bi marker test, a da nikad ne zapiše ništa.

Zato skener traži **import specifier** pisca (`from '.../record-ticket-change'`, `from '.../record-collaboration-change'`, `from '.../audit-bulk-ticket-change'`, `from '.../change-log/record-change-log'`) ili poziv `recordChangeLog(`, prihvata oba stila navodnika, i **ne** prihvata spominjanje u komentaru. To je pokriveno fiksnim testovima u specu.

## 3. Tri ishoda, nikad „ne znam"

`change-log-mutation-coverage.ts` dijeli svaki fajl koji mijenja logovanu tabelu bez vlastitog upisa u jednu od tri klase:

| klasa | značenje | dokaz u specu |
|---|---|---|
| *(pokriven sam)* | fajl uvozi pisca i piše red | skener ga ne prijavljuje |
| `delegates` | red piše pozivalac za cijelu operaciju | `loggedBy` mora postojati i **mora sadržavati** import pisca; ne smije biti isti fajl |
| `not-history` | upis nije promjena koju historija treba pokazati | mora imati kategoriju i rečenicu razloga; `loggedBy` je zabranjen |

Kategorije `not-history` nisu slobodan tekst nego zatvoren skup, jer „izuzetak" bez razloga je rupa sa imenom:

| kategorija | zašto nije historija | primjeri |
|---|---|---|
| `derived` | vrijednost se preračunava iz drugih redova; odluka je zapisana tamo gdje je donesena | SLA stanje tajmera, `firstResponseAt` iz poruke, klasifikacija priloga izvedena pri čitanju |
| `counter` | keširani agregat (broj pregleda, suma ocjena) | `ratingCount`/`ratingSum`, brojači portala |
| `liveness` | znak prisustva, ne sadržaj | `lastHeartbeatAt` |
| `config-snapshot` | redovi su sadržaj jedne već zapisane config verzije | vraćanje routing/settings/SLA snimke |
| `privacy-maintenance` | brisanje/anonimizacija/legal hold; change log je ono što ove radnje **ne smiju** prepisati | anonymization executor, scrub-*, retention executors |
| `audit-log-owner` | radnja je po dizajnu u AuditLog-u | `cli/secrets.ts` (rotacija tajni) |
| `seed` | demo/baseline podaci van korisničkog zahtjeva | seed skripte |

**Zamjena za `delegates` je provjerena, ne tvrđena**: `checkChangeLogMutationCoverage` čita `loggedBy` fajl i traži u njemu import pisca. Delegacija na modul koji ne piše ništa pada test — to je fiksni test `rejects a delegation to a module that writes nothing`.

## 4. Šta spec čuva

`change-log-mutation-coverage.spec.ts` prolazi kroz `src/**` (bez `generated/`, bez `.spec.ts`) i pada na:

1. **novu rupu** — fajl koji mutira logovanu tabelu bez upisa i bez zapisa u tabeli;
2. **ustajalu liniju** — zapis tvrdi skup entity tipova koji fajl više ne mutira (preimenovan fajl, uklonjena mutacija);
3. **neosnovanu delegaciju** — `loggedBy` koji ne piše ništa, ili `delegates` bez `loggedBy` (i obrnuto: `loggedBy` na kategoriji koja ga ne smije imati);
4. **izuzetak bez objašnjenja** — prazan `reason`;
5. **nepokriven entity tip** — `changeLogEntityTypes` vrijednost koja nema svoj model u mapi skenera (dodavanje tipa bez modela pada odmah).

Uz to, spec traži da skener na cijelom repou vrati **više od 20** mutacija: prazna lista bi inače značila „sve je pokriveno" i to bi bio najgori mogući zeleni test.

## 5. Rezultat na današnjem kodu

34 fajla, svi odlučeni: **12 `delegates`**, **22 `not-history`** (8 privacy-maintenance, 5 derived, 3 config-snapshot, 2 counter, 2 seed, 1 liveness, 1 audit-log-owner). Nijedan nije ostao „za kasnije": klasifikacija je potpuna, a svaka `delegates` linija pokazuje na modul koji spec stvarno provjerava.

Ograničenje je zapisano u zaglavlju modula, ne prećutano: skener gleda Prisma delegate pozive, pa `$executeRaw*` nad logovanom tabelom ne bi vidio. Svi današnji raw statement-i su u change-log, retention i anonymization modulima gdje su pisci eksplicitni; novi raw upis nad logovanom tabelom mora proći ručni pregled — i to je stavka za budući paket ako se pojavi.

## 6. Testovi

```
PASS src/modules/change-log/change-log-mutation-coverage.spec.ts
Tests: 11 passed
```

11 testova: 5 nad stvarnim izvorom, 6 fiksnih nad skenerom. Uz to `npx jest src/modules/change-log` — 34 suita, 314 testova, bez promjena u postojećim.
