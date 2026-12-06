# W3.71 — `BA-clog-07`: niz je jedna vrijednost, ne niz pozicija

**Datum:** 2026-10-29
**Nalaz:** [`BA-clog-07`](../audits/43-change-log.md#4-prazne-strukture-i-array-semantika) (array indeks diff pretvara insert/reorder u netačnu/noisy seriju replace promjena, P2)
**Veze:** [`W3.17`](414-w317-ba-clog-01-missing-null-op-model.md) (op model `add`/`remove`/`replace`), [`W3.18`](415-w318-ba-clog-02-empty-containers.md) (rekurzivni diff, jedan `replace` za kontejner drugog tipa, root `''`), [`W3.70`](437-w370-ba-clog-06-json-pointer-paths.md) (RFC 6901 pointeri; keyed putanja bila bi drugi jezik putanja), [`W3.20`](417-w320-ba-clog-04-central-redaction.md) (redakcija po leaf ključu, sada i unutar cijelog niza)

**Numeracija:** paket je u planu bio `W3.33`; `W3.33` je zauzeo `BA-config-versioning-11`, pa je broj dodijeljen po pravilu [`§5.5a`](../EXECUTION-PLAN-REMAINING.md#55a-numeracija-paketa) — **prvi slobodan broj** (`W3.71`).

## 1. Defekt: pozicija tvrdi identitet koji nema

`W3.18` je diff pretvorio u rekurzivno poređenje čvorova, ali je za nizove ostavio staro pravilo: **dva niza ⇒ rekurzija po indeksu**. Indeks je pozicija, a pozicija nije identitet:

| promjena | zapisano prije | zašto je netačno |
| --- | --- | --- |
| `['a','c']` → `['a','b','c']` | `replace /tags/1`, `replace /tags/2` | element na poziciji 1 nije „zamijenjen" — umetnut je novi, a stari se pomjerio |
| `['validate','shadow']` → `['shadow','validate']` | `replace /steps/0`, `replace /steps/1` | nijedna vrijednost nije zamijenjena; jedan red je pomjeren |
| `[1,2,3]` → `[1,3]` | `replace /ids/1`, `remove /ids/2` | brisanje na poziciji 1 prikazano kao izmjena vrijednosti, a rep kao „uklonjen" |
| `[{id:'r1',groupId:'it'}]` → `[{id:'r1',groupId:'hr'}]` | `replace /rules/0/groupId` | ovo je jedini slučaj koji je *izgledao* tačno, i zato je najopasniji: čitač nauči da child putanje unutar niza znače nešto |

Za audit trag to nije „previše šuma" nego **tvrdnja koja nije istinita**: red koji kaže „vrijednost na `/rules/0/groupId` je bila `it`, sada je `hr`" opisuje dokument u kojem pravilo na poziciji 0 može biti sasvim drugo pravilo. Čitač to ne može otkriti — svaki red izgleda kao normalna izmjena. Insert na početak liste od 200 elemenata proizvodi 200 redova, od kojih nijedan ne imenuje stvarnu promjenu.

## 2. Odluka: stable-key kolekcija ili whole-array marker

Audit je tražio **jedno od dva**: keyed collection semantika (elementi po stabilnom ključu) ili whole-array marker. Odabran je **whole-array marker** — niz se poredi kao jedna vrijednost, pa razlika daje **jedan `replace` na putanji niza**.

| kriterij | keyed collection (`/rules/r1/groupId`) | whole-array `replace` na `/rules` |
| --- | --- | --- |
| jezik putanja | **drugi** jezik: `/rules/r1` nije RFC 6901 pointer u niz (token `r1` se nad dokumentom ne razrješava) | isti pointer jezik kao `W3.70`; `replace` na `/rules` validno razrješava |
| identitet | traži **registar ključeva po kolekciji** — svaki producent change-log reda (50+ tokova, `config-versioning`, ticket form data, SLA, routing) mora se složiti koji je ključ identitet; lista primitiva identitet nema uopšte | nema pretpostavke o sadržaju |
| reorder | op model (`W3.17`/`W3.19`) poznaje samo `add`/`remove`/`replace`; `move` ne postoji, pa reorder nema tačan izraz ni tada | reorder je `replace` — tačno, jer niz zaista nije isti niz |
| brisanje elementa | `remove /rules/r1` — lijepo, ali samo ako ključ postoji | `replace /rules` sa oba cijela niza |
| granularnost prikaza | visoka | niska (vidi §6) |

Tri razloga su presudila, po težini:

1. **Keyed putanja vraća drugi jezik putanja.** `W3.70` je upravo uklonio ambiguoznost tako što je putanja postala pointer nad dokumentom. `/rules/r1` nije takav pointer: to je adresa u *kolekciji*, a ne u JSON vrijednosti. Uveli bismo dva formata u isto polje `changes[].path`, a `readChangeLogPathTokens`/redakcija/`domainOfPath`/frontend prikaz morali bi da razlikuju koji je koji — bez markera u persisted JSON-u (to je `BA-clog-11`).
2. **Identitet je registar, ne svojstvo diffa.** Da bi keyed semantika radila, diff mora znati koji je ključ identitet za **svaku** listu koju vidi. To znanje ne postoji u podacima; ono bi bilo konfiguracija po putanji (`/routing/rules` → `id`, `/tickets/.../attachments` → `fileId`, …) koju mora održavati svaki poziv change-loga. Diff utility koji prima arbitrary JSON (tako ga zove 50+ tokova) ne može to pretpostaviti, a pogrešna pretpostavka je gora od coarse odgovora: dva različita elementa sa istim ključem spojila bi se u jedan red.
3. **Op model nema `move`.** I sa savršenim ključevima, reorder bi morao biti izmišljen (`remove`+`add` para, ili `replace` sa indeksima) — dakle ponovo netačan red. Problem koji ovaj paket rješava ne bi bio riješen.

Whole-array marker je pritom **već postojeće pravilo** iz `W3.18` za „kontejner drugog tipa": tamo gdje nema smislenog child-level čitanja, diff vraća jedan `replace` sa obje cijele vrijednosti. Niz se sada ponaša isto, jer za niz koji se promijenio child-level čitanje po poziciji **nije** smisleno.

## 3. Pravilo

U `build-deterministic-diff.ts`, grana za dva niza:

```ts
if (Array.isArray(before) && Array.isArray(after)) {
  return jsonEquals(before, after) ? [] : [{ op: 'replace', path, before, after }];
}
```

| situacija | rezultat |
| --- | --- |
| nizovi jednaki (uključujući nizove objekata sa drugim redoslijedom ključeva) | bez reda — `canonicalizeJson` prije poređenja čini `JSON.stringify` poređenje stabilnim |
| nizovi različiti (insert, append, remove, reorder, izmjena bilo kojeg elementa) | jedan `replace` na putanji niza, sa oba cijela niza |
| niz na rootu | `replace` sa path `''` (isto kao `W3.18` za root kontejner) |
| niz ↔ objekat, niz ↔ `null`, niz ↔ primitiv | `replace` — nepromijenjeno `W3.18` pravilo |
| niz se pojavio ili nestao cijeli | `add` / `remove` sa nizom kakav jeste — nepromijenjeno |
| niz unutar objekta koji se takođe promijenio | niz dobija svoj red na svom pointeru, objekt se dalje grana po ključevima |
| niz unutar niza | nema posebnog reda: vanjski niz je jedna vrijednost, pa je unutrašnji niz dio njegove vrijednosti |

Posljednji red je namjeran: pravilo se primjenjuje na **svaki** nivo, ali ako se vanjski niz promijenio, unutrašnji se ne razlaže — inače bismo vratili pozicijsko čitanje kroz jedna vrata.

## 4. Posljedice na potrošače

Niz se ponaša kao vrijednost, pa se mijenja **šta** diff vraća, ne **oblik** zapisa: `changes[].path` je i dalje pointer, `op` je i dalje iz skupa `add`/`remove`/`replace`.

- **`config-versioning`** (`diffConfigSnapshots` → change-log diff): dvije asercije su se oslanjale na child putanje unutar niza i obje su sada prevedene na novu semantiku **bez slabljenja**:
  - `config-versioning.validate.spec.ts` je tvrdio `changes.some(entry => entry.path.includes('groupId'))`; sada tvrdi **tačan** red `replace /routing/rules` sa oba niza (`toEqual`), pa dokaz o reuse-u diffa postoji i dalje, a uz njega i tvrdnja da element nije imenovan.
  - `build-config-apply-plan.spec.ts`: pražnjenje `routing.rules` bilo je `remove /routing/rules/0` (1 uklonjeno). Sada je `replace /routing/rules` (1 zamijenjeno, 0 uklonjeno), a `totals` prati domenske brojače. **Brojači plana broje diff redove**, ne elemente — plan kaže „routing: replace, 1 red", a `mode: 'replace'` već nosi tvrdnju da se mijenja cijela kolekcija. Granularnost je zapisana kao ograničenje (§6.2), ne prećutana.
- **Redakcija** (`change-log-redaction.ts`): `redactValue` se i prije spuštao kroz cijele vrijednosti (kontejnerski `replace` postoji od `W3.18`), pa niz zamijenjen cijeli ostaje redaktovan po leaf ključu; `redactedPaths` imenuje element indeksom (`/integrations/0/apiKey`). Dodat je test koji to pinuje — širi zapis ne smije postati širi **leak**.
- **`domainOfPath`** (apply plan) čita prvi segment pointera; `/routing/rules` daje `routing` kao i prije — domen se ne mijenja, mijenja se samo dubina putanje.
- **Frontend**: bez izmjene. `changeLogDiffPath` već prikazuje pointer (`routing.rules`), a vrijednosti se serijalizuju (`stringifyDiffValue`/`stringifyChange`) — niz se prikazuje kao JSON, što je isti tretman koji su kontejneri imali od `W3.18`. Nema child putanja koje bi trebalo sakriti, jer ih više nema.
- **Ticket/routing/SLA/install** builderi proizvode iste `changes` redove kao i prije za ne-nizove; njihove asercije nisu trebale izmjenu.

## 5. Dokaz

- **`build-deterministic-diff.arrays.spec.ts` (12, nov):** insert u sredinu, reorder jednake dužine, brisanje, append, jednaki nizovi (uključujući objekte sa drugim redoslijedom ključeva) ⇒ prazan diff, izmjena objekta unutar niza imenuje **niz** a ne element (`/rules` i eksplicitna provjera da nema `/rules/<indeks>`), ugniježđeni niz unutar objekta koji se takođe promijenio, root niz, niz↔objekat i niz↔`null` (nepromijenjeno `W3.18`), cijeli niz kao `add`/`remove`, i tabela od pet različitih izmjena gdje svaka daje **tačno jedan** red na putanji niza.
- **Ažurirani postojeći:** `build-deterministic-diff.containers.spec.ts` („empty container inside an array" — prazan kontejner u nizu sada je dio vrijednosti niza), `build-deterministic-diff.path-collisions.spec.ts` („array element by position" → niz se imenuje cijeli; array-indeks vs numeric-ključ i dalje bez konflacije).
- **Redakcija:** `change-log-redaction.spec.ts` (+1: tajna unutar cijelog niza redaktovana, `redactedPaths` sa indeksom).
- **`config-versioning`:** `config-versioning.validate.spec.ts` i `build-config-apply-plan.spec.ts` prevedeni na novu semantiku (§4).
- **Lokalno zeleno:** `change-log` **15 suita / 117 testova**; `config-versioning + tickets + change-log` **189 suita / 1 161 test**; `settings + routing + sla + install` **146 suita / 667 testova**; `npx nest build` i `eslint` na izmijenjenim fajlovima čisti. E2E acceptance nije pokrenut lokalno — gate je CI.

## 6. Ograničenja (zapisana, ne prećutana)

1. **Nema identiteta elemenata.** Niz se ne razlaže, pa red ne kaže *koji* je element dodat ili uklonjen — samo da niz nije isti. To je namjerna posljedica odluke iz §2 i jedina varijanta koja ne tvrdi nešto neistinito bez registra identiteta po kolekciji. Ako nekad zatreba granularnost, ispravan put je domain-level diff sa eksplicitnom šemom (keyed kolekcije u *domenu*, ne u generic utilityju), ne vraćanje pozicijskog čitanja.
2. **Apply plan gubi element-granularnost brojača.** „Obrisana sva pravila rutiranja" čita se kao `replaced: 1`, `removed: 0` umjesto `removed: 1`. Plan imenuje domen i mode, pa odluka operatora ostaje ista; brojevi su brojevi **diff redova**.
3. **Payload raste kad se mijenja jedan element velikog niza:** oba cijela niza idu u jedan red. Dupliciranje before/after vrijednosti je postojeći nalaz `BA-clog-13` (`W3.77`); ovaj paket ga ne pogoršava za ne-nizove, a za nizove mijenja N malih redova u jedan veliki — po pravilu manje ukupnih bajtova, ali sa većim pojedinačnim redom.
4. **`move` ne postoji** u op modelu, pa se reorder ne može zapisati kao pomjeranje — ni prije, ni sada; razlika je što sada zapis ne tvrdi ništa o pomjeranju.
5. **Legacy redovi** sa pozicijskim child putanjama (`/rules/0/groupId`) ostaju u bazi i čitaju se kako su zapisani — `readChangeLogDiffEntry` ih prihvata (validan pointer), a tumačenje im je ono koje su imali pri upisu. Novi redovi su coarse, ali istiniti; miješanje u istoj historiji je vidljivo iz samog oblika (child putanja unutar niza postoji samo u starim redovima).
