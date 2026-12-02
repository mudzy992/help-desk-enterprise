# W3.17 — `BA-clog-01`: odsutan path nije `null`

**Datum:** 2026-12-03
**Nalaz:** [`BA-clog-01`](../audits/43-change-log.md#3-diff-semantika--missing-i-null) (P1, `change-log`)
**Veze:** audit 43 §3 (missing/null), §16 red 01; [`W3.16`](413-w316-ba-clog-05-change-log-transaction.md) (`BA-clog-05`, isti payload, drugi sloj); `BA-clog-02` (prazne strukture) i `BA-clog-06` (dot-path escaping) ostaju otvoreni

## 1. Nalaz

`buildDeterministicDiff` je čitao obje strane kao:

```ts
const previous = beforePaths.has(path) ? beforePaths.get(path) : null;
const next     = afterPaths.has(path)     ? afterPaths.get(path)     : null;
```

`flattenJsonPaths` emituje **samo postojeće** putanje, pa je `null` bio i „polje nema vrijednost" i „polje ne postoji". Zato su sljedeće promjene bile **potpuno nevidljive** — nula zapisa u change logu:

- `{}` → `{ field: null }`;
- `{ field: null }` → `{}`;
- nested missing → `null` i `null` → deleted;
- array slot kojem je vrijednost `null` naspram nepostojećeg slota.

Posljedica nije kozmetička: log više ne može dokazati da je polje eksplicitno očišćeno (`null`) ili fizički uklonjeno (nema ga). Za konfiguraciju, SLA, routing i ticket form data to je poslovno različita činjenica, a audit je tražio eksplicitni sentinel/op model (`add/remove/replace`) umjesto preopterećenog `null`-a.

## 2. Rješenje

### 2.1 Op model u tipu

```ts
type ChangeLogDiffEntry =
  | { op: 'add';     path: string; after: JsonValue }
  | { op: 'remove';  path: string; before: JsonValue }
  | { op: 'replace'; path: string; before: JsonValue; after: JsonValue };
```

Strana koja ne postoji **nije zapisana**, umjesto da bude zapisana kao `null`. To je cijela razlika: `add` sa `after: null` sada znači „postavljeno na null", a ne „nije bilo ničega".

### 2.2 Presence, ne vrijednost, odlučuje operaciju

`buildDeterministicDiff` više ne koalescira:

- path samo u `after` → `add`;
- path samo u `before` → `remove` (i kad je uklonjena vrijednost bila `null`);
- path na obje strane sa različitom vrijednošću → `replace`;
- path na obje strane sa istom vrijednošću → ništa.

Redoslijed je i dalje sortiran po pathu, pa je payload determinističan kao i prije.

### 2.3 Legacy redovi se čitaju, ne izmišljaju

Redovi upisani prije ovog paketa imaju `{path, before, after}` sa `null`-om koji znači oboje. Ta informacija je nepovratno izgubljena, pa `readChangeLogDiffEntry` takav red čita kao **`replace`** — to je jedina operacija koja zadržava obje vrijednosti bez tvrdnje da zna koja je strana nedostajala. Novi redovi (`op` prisutan) se validiraju: `add` bez `after`, `remove` bez `before`, `replace` sa samo jednom stranom, nepoznat `op`, prazan path ili ne-objekat se **odbacuju** — neispravan red ne može ponovo uvesti „fantom before".

`listChangeLogs`/`listChangeLogPage` normalizuju `diff.changes` na jednom mjestu, pa ticket history, routing, SLA i config-version viewovi dijele jedno tumačenje istog JSON-a.

### 2.4 Potrošači: odsutno se vidi kao odsutno

- **Ticket history** (`load-ticket-history`): `add` nema `from`, `remove` nema `to`; eksplicitni `null` u polju više ne izgleda kao „polje je očišćeno".
- **Postavke** (`build-setting-change-log-diff`): redakcija prepisuje samo stranu koja postoji (i `resetDependents` je sada `add`), pa secret redakcija ne može vratiti `before: null` u `add`.
- **Frontend** (`change-log-diff-view.ts`): `changeLogDiffSides` vraća `present` po strani; routing tabela, SLA red i config-version diff prikazuju `ui.changeLog.notSet` („nije postojalo") i `ui.changeLog.removed` („uklonjeno") umjesto crtice koja je izgledala isto kao pravi `null`. Legacy redovi bez `op` prikazuju obje strane kao prije.

## 3. Dokaz

**`build-deterministic-diff.missing-null.spec.ts` — 7:**

1. `{}` → `{field: null}` je `add` sa `after: null`;
2. `{field: null}` → `{}` je `remove` sa `before: null`;
3. nested u oba smjera (`a.b`);
4. pravi `null` ↔ vrijednost ostaje `replace` (u oba smjera);
5. `null` → `null` ne emituje ništa;
6. `add` nema `before`, `remove` nema `after` (provjera ključeva, ne samo vrijednosti);
7. miješani `remove`/`replace`/`add` ostaje sortiran po pathu.

**`read-change-log-diff-entry.spec.ts` — 4:** svaki `op` sa dozvoljenom stranom; legacy red ⇒ `replace` (bez nagađanja); odbacivanje neispravnih (`add` bez `after`, `move`, prazan path, skalari); nečitljiv payload ⇒ prazan niz umjesto izuzetka.

**Frontend `change-log-diff-view.spec.ts` — 4:** `add` skriva `before` i kad je nova vrijednost `null`; `remove` skriva `after` i kad je stara vrijednost bila `null`; `replace` zadržava obje strane; legacy red prikazuje obje.

**Ažurirani postojeći testovi:** `settings.change-log.spec.ts` (2 reda sada `op: 'replace'`), `persist-install-completion.spec.ts`, `config-version-helpers.spec.ts` (format sa odsutnom stranom).

Lokalno: backend `jest` (9 direktorija) **321 suite / 1738 testova**; frontend `vitest run` **487 fajlova / 1970 testova**; `tsc --noEmit` (backend), `tsc -p tsconfig.app.json` (frontend), ESLint oba — zeleni.

## 4. Migracija

Nema. `diff` je JSON kolona; mijenja se oblik zapisa unutar nje, a stari redovi se čitaju kroz `readChangeLogDiffEntry`. Nijedan red se ne prepisuje retroaktivno — prepisivanje bi bilo tvrdnja o prošlosti koju podaci ne podržavaju.

## 5. Granica

- **`{}` ↔ `[]` i prazni kontejneri ostaju nevidljivi** — `flattenJsonPaths` emituje samo primitive, pa prazan objekt/niz nema path. To je `BA-clog-02` (`W3.18`), ne ovaj paket; op model ga ne rješava i ne tvrdi da rješava.
- **Path je i dalje dot-string bez escapinga** — `{ "a.b": 1 }` i `{ a: { b: 1 } }` kolidiraju. To je `BA-clog-06`; prelazak na JSON Pointer je zasebna promjena formata i zaseban dokaz.
- **Array indeksi** se i dalje flatteniraju po poziciji, pa insert/reorder izgleda kao serija `replace` — `BA-clog-07`.
- **`add`/`remove` ne opisuju cijeli kontejner**, samo leaf path. Dodavanje praznog objekta i dalje ne proizvodi zapis (vidi prvu točku).
- **Legacy redovi se ne mogu popraviti**: `replace` je najmanja laž koju reader izgovara, i to je eksplicitno dokumentovano u kodu i testu.
