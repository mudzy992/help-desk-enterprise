# W3.18 — `BA-clog-02`: kontejner ima svoj path

**Datum:** 2026-12-03
**Nalaz:** [`BA-clog-02`](../audits/43-change-log.md#4-prazne-strukture-i-array-semantika) (P1, `change-log`)
**Veze:** audit 43 §4 (prazne strukture), §16 red 02; [`W3.17`](414-w317-ba-clog-01-missing-null-op-model.md) (`BA-clog-01`, isti diff, prethodni sloj); `BA-clog-07` (keyed array semantics) ostaje otvoren

## 1. Nalaz

`flattenJsonPaths` je emitovao **samo primitive leaf**. Prazan objekt ili niz nije imao nijedan leaf, pa nije imao ni path:

| promjena | stari diff |
| --- | --- |
| `{}` → `{field: {}}` | prazno |
| `{field: []}` → `{}` | prazno |
| `{}` ↔ `[]` na rootu | prazno |
| `{field: 1}` → `{field: {}}` | samo `remove field` — nova struktura nije opisana |
| `{field: {a: 1}}` → `{field: {}}` | `remove field.a`, što je tačno ali ne kaže da je kontejner ostao |

Change log je tako mogao tvrditi da se ništa nije dogodilo kad se pojavio prazan objekt, ili opisati pola promjene. Za config snapshot, SLA raspored, routing uslove i ticket form data prazan kontejner je stvarno stanje, ne odsustvo stanja.

## 2. Rješenje

### 2.1 Diff više nije „mapa leafova", nego rekurzija po čvorovima

`buildDeterministicDiff` poredi čvorove, ne flattenirane leafove:

```
diffNode(before, after, path):
  oba su objekti      -> rekurzija po uniji ključeva (kontejner sam ne dobija red)
  oba su nizovi       -> rekurzija po indeksima (BA-clog-07 netaknut)
  jedan je kontejner, drugi nije (ili object vs array)
                      -> JEDAN replace na tom pathu, sa obje cijele vrijednosti
  postoji samo jedna strana
                      -> add / remove sa vrijednošću kakva jeste, uključujući {} i []
```

Posljedice:

- `{}` → `{field: {}}` je `add field` sa `after: {}`;
- `{field: []}` → `{}` je `remove field` sa `before: []`;
- `{field: 1}` → `{field: {}}` je **jedan** `replace field 1 → {}` (prije: samo `remove`, bez nove strukture);
- `{field: {a:1}}` → `{field: {}}` ostaje `remove field.a` — kontejner i dalje postoji, pa nema reda za njega;
- `{}` ↔ `[]` na rootu je `replace` na **root pathu** `''`;
- root primitive (`5` → `6`) sada ima path, prije nije imao nijedan.

### 2.2 Root path

Root je `''` — JSON Pointer root, što je i format koji `BA-clog-06` uvodi za sve pathove, pa nema drugog prelaza kasnije. `readChangeLogDiffEntry` zato više ne odbacuje prazan path: on je legitiman za „cijela vrijednost je zamijenjena", a ne malformed zapis. Za prikaz, frontend mapira `''` → `$`, jer prazna ćelija izgleda kao bug u renderu.

### 2.3 Odsutan podstablo je jedan red, ne N leafova

`{a: {b: {}}}` → `{}` sada daje `remove a` sa `before: {b: {}}` — jedan red koji nosi cijelu uklonjenu vrijednost, umjesto leaf po leaf. To je i čitljivije i manje podložno tome da pola stabla nestane iz prikaza.

### 2.4 `flatten-json-paths.ts` je uklonjen

Nakon prelaska na rekurziju nije ga koristio niko osim starog diffa. Ostaviti ga značilo bi ostaviti tačno onu funkciju koja je uzrokovala nalaz, spremnu da je neko ponovo upotrijebi.

## 3. Dokaz

**`build-deterministic-diff.containers.spec.ts` — 10:**

1. prazan objekt koji se pojavio ⇒ `add` sa `after: {}`;
2. prazan niz koji je nestao ⇒ `remove` sa `before: []`;
3. `{}` ↔ `[]` na rootu ⇒ `replace` na `''` (oba smjera);
4. primitive → prazan kontejner ⇒ jedan `replace` (oba smjera);
5. objekt → niz na istom pathu ⇒ jedan `replace`, bez pomiješanih child pathova;
6. pražnjenje kontejnera ide kroz djecu (`remove field.a`), bez ponovnog `add`/`remove` kontejnera;
7. odsutno podstablo ⇒ jedan `remove` sa cijelom vrijednošću;
8. prazan kontejner unutar niza dobija indeks (`a.0`);
9. ista prazna struktura na obje strane ⇒ tiho;
10. root primitive i `null` → `{}` dobijaju path `''`.

**Ažurirano:** `read-change-log-diff-entry.spec.ts` (root path je valjan; ne-string path je malformed), `build-deterministic-diff.spec.ts` i `missing-null.spec.ts` prolaze nepromijenjeni — op model iz W3.17 ostaje netaknut.

**Frontend:** `change-log-diff-path` test u `change-log-diff-view.spec.ts` (root ⇒ `$`) i `config-version-helpers.spec.ts` (`$: {} → []`).

Lokalno: backend **354 suite / 1933 testa** (10 direktorija), frontend **487 fajlova / 1971 test**, `tsc` oba, ESLint oba, Prettier čist.

## 4. Migracija

Nema. `diff` je JSON kolona; mijenja se kako se payload računa, a stari redovi se i dalje čitaju kroz `readChangeLogDiffEntry` (legacy bez `op` ⇒ `replace`). Nijedan red se ne prepisuje.

## 5. Granica

- **Array semantika ostaje pozicijska**: insert na početak i dalje izgleda kao serija `replace`, reorder kao masovna izmjena. Keyed collection semantics je `BA-clog-07` i traži odluku o stabilnom ključu po domenu — nije dio ovog paketa.
- **Path je i dalje dot-string**: root je `''` (JSON Pointer root), ali escaping segmenata (`a.b` kao literalni ključ) je `BA-clog-06`.
- **`create` sa praznim `changes` je i dalje moguć** ako je snapshot identičan — ali to je sada istinita tvrdnja (nema razlike), a ne posljedica izgubljenih leafova. Da `create` ne smije imati prazan diff, i da `action`/`entityType`/`entityId` moraju biti konzistentni, traži `BA-clog-03` (`W3.19`).
- **Kontejner se ne emituje kao zaseban red kad ima djecu** — dijete-redovi ga opisuju; cijela vrijednost je uvijek u `before`/`after` snapshotu na redu.
