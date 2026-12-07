# W3.75 — `BA-clog-11`: perzistirani diff se čita po verziji, ne castuje

**Datum:** 2026-12-29
**Nalaz:** [`BA-clog-11`](../audits/43-change-log.md#11-read-api-helper) (persisted JSON se castuje bez version/schema validacije, P2)
**Veze:** [`W3.17`](414-w317-ba-clog-01-missing-null-op-model.md) (op model koji se čita), [`W3.70`](437-w370-ba-clog-06-json-pointer-paths.md) (putanje), [`W3.72`](440-w372-ba-clog-08-append-only-chain.md) (hash pokriva diff), [`W3.74`](442-w374-ba-clog-10-bounded-history-reads.md) (isti read helper), `BA-clog-16` (budžet dubine/veličine pri upisu ostaje otvoren)
**Migracija:** **nema.** Verzija živi **unutar** `Json` kolone `diff`, pa nema nove kolone ni backfill-a.

## 1. Defekt

`ChangeLog.diff` je `Json` kolona; Prisma je vraća kao `unknown` — tačno zato što u njoj može biti sve što je neki bug, ručni `UPDATE`, starija ili novija verzija aplikacije tamo ostavila. Svaki čitač je taj `unknown` pretvarao u `ChangeLogDiffPayload` sa `as`:

```ts
const diff = entry.diff as Partial<ChangeLogDiffPayload> | null | undefined;
return {
  action: diff?.action ?? changeLogActions.update,
  before: diff?.before ?? null,
  changes: readChangeLogDiffEntries(diff?.changes),
  ...
};
```

Cast nije provjera, nego obećanje koje podaci nisu dali. Tri različita reda davala su isti bezazlen izgled:

| stanje reda | šta je čitač rekao | šta je bilo istina |
| --- | --- | --- |
| `action` nedostaje | `update` | ne znamo šta se dogodilo |
| `changes` nedostaje ili nije niz | „nema izmjena" | zapis nije pročitan |
| `before` nije JSON (npr. `Date`, `NaN`, ciklus) | proslijeđen dalje kao `JsonValue` | vrijednost se ne može prikazati |

Isti problem je bio i u `readChangeLogDiffEntry`: `record.after as JsonValue`. Taj cast je bio tačan za redove koje je pisao ovaj writer, ali ništa to nije provjeravalo — a „tačno za podatke koje očekujem" je upravo definicija kvara koji se ne vidi.

Treći dio defekta je bio u **piscu**: red nije rekao po kojim pravilima je napisan. Čitač je zato morao biti ili prestrog (i skrivati historiju) ili preblag (i izmišljati značenje). Nije bilo treće opcije jer nije bilo podatka.

## 2. Šta je sada ugovor

### 2.1 Verzija je dio zapisa

`change-log-diff-versions.ts`:

| verzija | oblik |
| --- | --- |
| `legacy` (1) | bez `version` ključa; `changes` mogu biti `{path, before, after}` **ili** `{op, path, …}` (redovi između `W3.17` i ovog paketa) |
| `v2` (2) | `{version: 2, action, resourceType, resourceId, before, after, changes, redactedPaths?}` — ono što ovaj build piše |

Verzija je **unutar** payload-a, a ne u koloni, iz dva razloga:

1. payload je ono što čitač treba da interpretira — tvrdnja o njegovom obliku pripada njemu;
2. `computeChangeLogDiffDigest` ide preko **cijelog** diffa, pa lanac hash-eva pokriva i verziju: red čija je verzija prepisana prestaje da verifikuje isto kao i red čiji je sadržaj prepisan. Da je verzija zasebna kolona, bila bi jedini dio zapisa koji lanac ne pokriva.

`toPersistedDiff` sada **gradi** payload polje po polje umjesto da prosljeđuje `...diff`:

- ključ koji je pozivalac slučajno stavio u `diff` ne može doći u kolonu — verzija je izjava pisca, ne pozivaoca;
- `JSON.parse(JSON.stringify(...))` ostaje (skida `undefined` koje spread može propustiti), ali sada radi nad vrijednostima koje je ta funkcija izabrala.

### 2.2 Čitač ima četiri odgovora, ne jedan

`parsePersistedChangeLogDiff(raw, subject)` vraća `status`, `version`, `droppedEntries`, `reason` i `diff`:

| status | značenje | `diff` |
| --- | --- | --- |
| `current` | red je pisao ovaj build; čita se **strogo** (`changes` mora biti niz, `action` mora biti poznat) | payload |
| `legacy` | red je stariji od verzije; čita se **tolerantno** — nedostajući `action` je `update`, nedostajući `changes` je prazna lista, unos bez `op` je `replace` | payload |
| `unsupported` | red je pisao **noviji** build; ne interpretira se | `null` |
| `invalid` | red se ne može pročitati ni tolerantno (nije objekat, verzija nije verzija, `action` je ime koje ovaj build ne poznaje, snapshot nije JSON) | `null` |

Asimetrija između `current` i `legacy` je namjerna: stari red se **ne može** popraviti, pa ga treba prikazati onako kako je pisan; novi red koji ne prolazi stroga pravila je korupcija i to treba da se vidi. „Nedostajući `action` je `update`" važi **samo** za `legacy` — ime akcije koje postoji ali nije u rječniku (`archive`) nikada se ne normalizuje, jer to nije nedostatak nego strano ime.

### 2.3 `diff: null` umjesto praznog diffa

`ChangeLogListEntry.diff` (i `RoutingChangeLogResponse.diff`, `SlaChangeLogResponse.diff`) je sada `ChangeLogDiffPayload | null`. Prazna lista `changes` je **tvrdnja** — „ništa se nije promijenilo" — i zato se ne koristi za „ne mogu ovo pročitati". Ovako tip prisiljava svakog potrošača da odluči šta će s tim, umjesto da tiho prikaže praznu tabelu.

Uz to idu tri polja koja čitaocu daju kontekst: `diffStatus`, `diffVersion` (`null` za redove starije od verzije) i `diffDroppedEntries` — broj unosa koje čitač nije mogao prihvatiti. Unos koji padne (nepoznat `op`, putanja koja nije validan pointer, vrijednost koja nije JSON) se **broji**, ne skriva.

### 2.4 Vrijednosti se validiraju, ne castuju

`readJsonValue(raw)` je provjera iza casta:

- prihvata `string`, `boolean`, `null`, konačan `number`, nizove i čiste objekte;
- odbija `undefined`, `NaN`, `Infinity`, `BigInt`, funkcije, `Date` i svaki objekat sa prototipom (jer `JSON.stringify` bi ga tiho pretvorio u nešto drugo);
- obilazak je **iterativan** i nosi lanac predaka, pa ciklus biva odbijen bez iscrpljivanja stacka, a dijeljena vrijednost (legalan JSON, npr. dva ključa pokazuju na isti objekat) **nije** ciklus.

Granice dubine i veličine **nisu** dio ovog paketa: to je budžet pri **upisu** (`BA-clog-16`), a odbijanje čitanja zbog veličine pretvorilo bi postojeći podatak u red koji se ne može prikazati.

### 2.5 Prikaz

- **Routing change log**: badge nosi `action · entityType` za čitljiv red, a za nečitljiv kaže *„zapis je napisan novijom verzijom…"* ili *„zapis nije moguće pročitati"*; tabela tijela ima jedan red sa istim objašnjenjem umjesto prazne liste. Kada je dio unosa odbačen, ispod tabele stoji `N izmjena u ovom zapisu nije prikazano`.
- **SLA change log**: ista dva slučaja u ćeliji diffa, plus ista napomena o odbačenim unosima.
- **Ticket history**: već je čitao `entry.diff?.changes`, pa je `null` za njega bio prirodan slučaj; nema promjene ponašanja.

Novi ključevi (`ui.changeLog.newerVersion`, `ui.changeLog.unreadable`, `ui.changeLog.droppedEntries_*`) postoje u **bs** i **en**, sa pluralima.

## 3. Šta ovaj paket NE tvrdi

1. **Nema nove kolone ni migracije.** Verzija je u `Json` payload-u; stare redove niko ne prepisuje (append-only + lanac).
2. **`unsupported` nije greška.** Red iz novijeg builda se odbija prikazati, ali ne baca izuzetak — historija ostaje dostupna, jedan red kaže da ga ovaj build ne može pročitati. Greška bi pretvorila rolling deploy u pad prikaza.
3. **Ne validira se semantika domena.** Parser provjerava oblik i tipove, ne „da li je `/status` legalan prelaz" — to je posao invarijanti pri upisu i domenskih čitača.
4. **Ne uvodi se read-time redakcija.** Ostaje odluka iz `W3.74`: `W3.20` redaktuje prije upisa.
5. **Budžet dubine/veličine/ciklusa pri upisu ostaje `BA-clog-16`.** Ciklus je ovdje odbijen na čitanju; writer-side limit nije uveden.
6. **Legacy redovi ne postaju bogatiji.** Za red bez verzije i dalje je nemoguće razlikovati „nije postojalo" od `null`; parser to ne izmišlja, nego ga čita kao `replace` i prijavljuje `legacy`.
7. **Retention zapisi ostaju `invalid` do `BA-clog-12`.** četiri retention putanje (`change-content-retention`, `config-content-retention`, dvije `knowledge-content-retention`) prepisuju `diff` u `{ redacted: "[redacted]" }` preko `updateMany`, pa red nema ni `action` ni identitet subjekta. Parser ga zato prijavljuje kao `invalid` — što je istinitije nego ranije, kada se takav red prikazivao kao „update bez izmjena". Davanje retentionu vlastitog (verzovanog) oblika, npr. `sealed` statusa upisanog u red, pripada `BA-clog-12`: retention je i vlasnik pitanja koji se dio zapisa smije uopšte zadržati.

## 4. Dokaz

Novi specovi:

- `read-json-value.spec.ts` — **7 testova**: prihvaćeni oblici, odbijeni (`undefined`, `NaN`, `Infinity`, `BigInt`, funkcija, `Date`), greška unutar kontejnera, ciklus bez stack overflow-a, dijeljena vrijednost nije ciklus, 20 000 nivoa dubine bez pada stacka;
- `parse-persisted-change-log-diff.spec.ts` — **12 testova**: strogo čitanje v2, tolerantno čitanje legacy (oba zapisa unosa), eksplicitna verzija 1, novija verzija → `unsupported`, nečitljivi oblici → `invalid` (`null`, niz, `"2"`, `2.5`, `0`), nepoznata akcija se ne normalizuje, ne-JSON snapshot nije `null`, brojanje odbačenih unosa, `changes` obavezan samo za v2, fallback na identitet reda, `redactedPaths` samo kad postoji, rezultat je validan JSON;
- `record-change-log.chain.spec.ts` — postojeći test sada tvrdi da je u redu **redaktovan diff + verzija**, i da hash opisuje upravo to (verzija je dio digesta);
- `routing-change-log-panel.spec.tsx` — **4 testa**: čitljiv red prikazuje izmjene, `unsupported` i `invalid` daju različite poruke, odbačeni unosi se prijavljuju, a čitljivi dio ostaje vidljiv.

Rezultati: vidi §5 izvještaja za puni broj suita/testova i CI.

## 5. Posljedice za sljedeće pakete

- `BA-clog-12` (retention) mora ići kroz `deleteChangeLogRows`, nikad direktnim brisanjem — nepromijenjeno.
- `BA-clog-16` (runtime limiti) sada ima jasnu granicu: `readJsonValue` je **provjera tipa**, ne budžet; limiti pri upisu treba da odbiju ono što `BA-clog-13` mjeri.
- `BA-clog-13` (dupliranje velikih vrijednosti) i `BA-clog-14` (request/transaction ID) mogu se nasloniti na `version` polje: novi ključ u payload-u više ne zahtijeva ni cast ni migraciju, ali **mijenja digest** — što je i poenta.
