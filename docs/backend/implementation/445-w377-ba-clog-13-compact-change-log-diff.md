# W3.77 — `BA-clog-13`: vrijednost se pamti jednom

**Datum:** 2027-01-06
**Nalaz:** [`BA-clog-13`](../audits/43-change-log.md#7-redaction-i-data-minimization) (before+after+changes višestruko dupliraju velike/confidential vrijednosti, P2)
**Veze:** [`W3.76`](444-w376-ba-clog-12-change-log-retention.md) (storage budžet i `largestDiffBytes` — mjerilo za ovaj paket), [`W3.75`](443-w375-ba-clog-11-versioned-diff-parser.md) (verzovani čitač), [`W3.70`](437-w370-ba-clog-06-json-pointer-paths.md) (putanje su JSON Pointeri — bez toga se vrijednost ne bi mogla naći)
**Migracija:** ne.

## 1. Defekt

Red je istu vrijednost nosio **tri puta**:

```
before:  { "description": "<4 KB teksta>", ... }
after:   { "description": "<4 KB teksta izmijenjen>", ... }
changes: [ { "path": "/description", "before": "<4 KB>", "after": "<4 KB>" } ]
```

Za tiket sa dugim opisom treća kopija je cijeli opis — na **svakom** ažuriranju, u tabeli koja se
(retention politikom) čuva godinama i koju niko ne briše. To nije samo storage: to je i PII
exposure — svaki čitalac koji dobije red dobije sadržaj tri puta, a `size`/`depth` ograničenja
(`BA-clog-16`) i budžet (`BA-clog-12`) moraju da računaju s tim.

Ključno zapažanje: **vrijednost u `changes` nije informacija, nego pokazivač.** Ista vrijednost
već stoji na istom putu u `before`/`after`. Kopija u `changes` nije treća činjenica, nego treći
trošak.

## 2. Šta je sada ugovor

### 2.1 Verzija 4 = kompaktan zapis

```json
{
  "version": 4,
  "action": "update",
  "resourceType": "ticket",
  "resourceId": "…",
  "before": { … },
  "after": { … },
  "changes": [
    { "op": "replace", "path": "/status" },
    { "op": "add", "path": "/tags" }
  ]
}
```

Snapshots ostaju **cijeli**. To nije nespremnost: retention/anonymizacija hodaju kroz njih
(`scrubJson`), a čitač koji bi morao da rekonstruiše stanje prije nego što ga pročita bio bi
skup i krhak. Ono što je izbačeno je **treća kopija istog sadržaja**, ne stanje.

### 2.2 Čitač rehidrira, potrošači se ne mijenjaju

`parsePersistedChangeLogDiff` vraća isti `ChangeLogDiffPayload` kao prije: `changes` ponovo nose
`before`/`after`. API, routing/SLA panel, `readChangeLogDiffEntries`, `list-change-logs` i svi
postojeći testovi rade bez promjene — kompaktnost je stvar **zapisa**, ne ugovora prema aplikaciji.

Rehidratacija ide kroz `resolveChangeLogPathValue(root, path)` (`resolve-change-log-path.ts`):

- `add` → vrijednost iz `after`; `remove` → iz `before`; `replace` → obje;
- „nema vrijednosti" je **odsustvo**, nikad `null` (null je vrijednost) — ključ koji ne postoji,
  indeks van granica, token u primitiv i putanja koja nije pointer svi vraćaju `ok: false`;
- indeks niza se prihvata samo u kanonskom obliku (`/tags/1`, ne `/tags/01` ni `/tags/-`);
- `~0`/`~1` se odmotavaju, pa ključ `a/b` ostaje jedna tokena;
- legacy dot putanja se **odbija**, jer `a.b` može biti jedan ključ ili dva — kompaktne redove
  piše samo ovaj build, i samo pointerima.

### 2.3 Nesaglasan red se broji, ne prikazuje

Ako se putanja ne resolvira na strani koju operacija traži, zapis se **odbacuje i broji**
(`droppedEntries`) — isto pravilo kao kod nečitljivih zapisa u `W3.75`. Alternativa bi bila
prikazati „polje se promijenilo u `undefined`", što je promjena koju niko nije napravio.

Vrijednost **u samom zapisu se ignoriše** ako je tamo: kompaktan red je definisan time *odakle*
čita vrijednost. Da čitač vjeruje zapisu, red bi mogao imati `changes` koji tvrdi jedno, a
snapshote koji tvrde drugo — a hash pokriva oboje, pa bi obje strane „verifikovale" uz dvije
različite istine.

### 2.4 Verzije koje build piše i čita

| verzija | pisac | čitanje |
|---|---|---|
| — (bez polja) | prije `W3.75` | `legacy`, tolerantno (oba pravopisa zapisa) |
| 1 | eksplicitni legacy | `legacy` |
| 2 | `W3.75`–`W3.76` | `current`, strogo, vrijednosti u zapisima |
| 3 | retention/erasure (`W3.76`) | `sealed` + razlog |
| **4** | **ovaj build** | `current`, strogo, vrijednosti iz snapshota |

`currentChangeLogDiffVersion = 4`, `maximumSupportedChangeLogDiffVersion = 4`. Red verzije 2 nije
„legacy": to je red ovog builda iz ranijeg izdanja i čita se strogo — tolerantno čitanje bi
maskiralo štetu u sopstvenim redovima.

## 3. Koliko se štedi

Za red sa promijenjenim opisom od 4 KB (`build-persisted-change-log-diff.spec.ts` mjeri tačno):

- prije: `|before| + |after| + |Δ vrijednosti|` ≈ 3 kopije promijenjene vrijednosti;
- poslije: `|before| + |after|` + `{op, path}` (nekoliko bajtova po zapisu).

Ušteda je **tačno veličina promijenjenih vrijednosti**, jer se ne mijenja ništa drugo. Za red gdje
se mijenja malo polje u velikom objektu ušteda je mala; za red gdje se mijenja veliki tekst — a to
je najčešći slučaj kod tiketa, članaka i config snapshotova — trećina reda nestaje. Mjeri se
postojećim `largestDiffBytes` i `bytes` iz [`W3.76`](444-w376-ba-clog-12-change-log-retention.md);
nema novog mjerila jer bi dva mjerila za istu stvar divergirala.

## 4. Šta ovaj paket NE tvrdi

1. **Nema delta-snapshota.** `after` se i dalje čuva cijeli. Rekonstrukcija `after` iz
   `before`+`changes` je izvodiva i uštedjela bi još do ~50 %, ali svaki potrošač koji danas čita
   `diff.after` sirovo (`scrub-change-mentions`, retention executor koji piše sealed payload,
   read API) morao bi prvo da je pozove — a pogrešna rekonstrukcija bi tiho pokazala stanje koje
   nikad nije postojalo. To je sljedeći korak, ne ovaj.
2. **Ne dira `before`+`after` duplikaciju nepromijenjenih polja.** Kod malih izmjena u velikom
   objektu najveći trošak su dva skoro identična snapshota; to rješava upravo delta-snapshot.
3. **Ne mijenja `BA-clog-16`** (granice veličine/dubine). Naprotiv: kompaktan zapis čini da
   ograničenje mjeri sadržaj, a ne tri kopije istog.
4. **Ne dira `redactedPaths`** — metadata, ne sadržaj.
5. **Ne mijenja ponašanje `recordServiceCatalogChange`**, koji i dalje piše `diff` mimo centralnog
   recordera (to je pokriveno drugim nalazom, ne ovim).

## 5. Dokaz

- `resolve-change-log-path.spec.ts` — **6 testova**: skalar i root, „odsutno" vs `null`, nizovi
  (kanonski indeks, `-`, `01`, van granica), escape (`~1`), odbijanje dot putanje, hod u primitiv;
- `build-persisted-change-log-diff.spec.ts` — **6 testova**: zapis nosi samo `op`+`path`, mjerenje
  uštede za 4 KB vrijednost, round-trip build→parse (uključujući `add` cijelog niza i `remove`),
  nerješive putanje se broje, vrijednost „prokrijumčarena" u zapis se ignoriše;
- `parse-persisted-change-log-diff.spec.ts` — +2 (v2 red strogo sa vrijednostima; v4 kao
  `current`; „noviji build" pomjeren na verziju 5);
- `record-change-log.chain.spec.ts` — zapisani red je `version: 4` sa `{op, path}`, hash se i dalje
  poklapa sa onim što je zapisano;
- modul `change-log` **283 testa**; ciljane suite (privacy, routing, sla, common/database, cli,
  config-versioning, knowledge-base, assets) **1143 testa**;
- specovi koji su čitali **zapisani** red (settings, install, `change-log-invariants` integracioni)
  sada tvrde oboje: zapis nosi `{ op, path }`, a čitač vraća vrijednosti — regresija u bilo kojoj
  polovini pada.
