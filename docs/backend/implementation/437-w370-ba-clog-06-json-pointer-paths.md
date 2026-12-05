# W3.70 — `BA-clog-06`: JSON Pointer putanje i kraj kolizija u change-log diffu

**Datum:** 2026-12-21
**Nalaz:** [`BA-clog-06`](../audits/43-change-log.md#5-path-kolizije) (dot path bez escaping-a kolidira sa literal dotted keyem i array/numeric segmentima, P2)
**Veze:** [`W3.17`](414-w317-ba-clog-01-missing-null-op-model.md) (op model je uveo `path`, escaping je ostavljen ovdje), [`W3.18`](415-w318-ba-clog-02-empty-containers.md) (root `''`, rekurzivni diff), [`W3.20`](417-w320-ba-clog-04-central-redaction.md) (`redactedPaths` i redakcija po leaf ključu)

**Numeracija:** ovaj paket je u planu bio `W3.32`, ali su `W3.32`–`W3.41` zauzeli config-versioning paketi izvršeni prije njega. Dodijeljen mu je **prvi slobodan broj** (`W3.70`) i pravilo je zapisano u [`EXECUTION-PLAN-REMAINING.md` §5.5a](../EXECUTION-PLAN-REMAINING.md#55a-numeracija-paketa).

## 1. Defekt: dvije različite promjene, jedna putanja

Putanja se gradila spajanjem ključeva tačkom. Diff je bio **mapa ključana putanjom**, pa su dva različita mjesta mogla pasti na isti ključ:

```
{ "a.b": 1 }        →  a.b
{ a: { b: 1 } }     →  a.b      ← ista putanja, drugo mjesto
```

Dotted ključevi nisu egzotika: `AppSetting` ključevi (`private.auth.mode`), dinamički form data i configuration JSON svi koriste namespace imena. U audit tragu to znači da jedna promjena **nestane**, a druga se prikaže sa tuđom vrijednošću — red koji tvrdi nešto što se nije dogodilo.

Isti problem u tri varijante:

1. `{"a/b": 1}` i `{a: {b: 1}}` u formatu bez escaping-a separatora (dot u ovom slučaju nije separator, ali isti mehanizam).
2. Numeric object key `0` i array indeks `0` — nisu razlučivi iz same putanje.
3. Redakcija je čitala `entry.path.split('.')`, pa je ključ `token.value` dijelila na `token` i `value`; nijedan dio nije bio u katalogu secreta, pa je **vrijednost tajne postavke završila u `changes`** (vidi §3).

## 2. Rješenje: RFC 6901 JSON Pointer kroz cijeli lanac

`backend/src/modules/change-log/change-log-path.ts` je sada jedini vlasnik jezika putanja:

| funkcija | značenje |
| --- | --- |
| `changeLogRootPath` (`''`) | korijen vrijednosti; isto značenje kao od `W3.18` |
| `joinChangeLogPath(prefix, token)` | dodaje token kao `/<escapovan token>` |
| `escapeChangeLogPathToken` / `unescapeChangeLogPathToken` | `~` → `~0`, `/` → `~1` (i obrnuto, u ispravnom redu) |
| `changeLogPathFromTokens` | gradi putanju iz segmenata (`redactedPaths`) |
| `readChangeLogPathTokens` | čita tokene; **legacy dot putanju** dijeli na tačke kao stari čitači |
| `isJsonPointerChangeLogPath` | pointer prepoznaje po vodećem `/` (i po `''` za root) |
| `isValidChangeLogPath` | pointer sa ispravnim escape-om ili legacy dot putanja |
| `readChangeLogPathLeaf` | zadnji token — ključ po kojem redakcija odlučuje |

`buildDeterministicDiff` sada gradi `/a/b` umjesto `a.b`; `{}` → `{a: {b: 1}}` i `{}` → `{"a.b": 1}` daju **dva reda** (`/a` sa cijelim objektom i `/a.b` sa brojem), a ne jedan.

### 2.1 Numeric key i array indeks

Token `0` je isti za array indeks i za object key `0` — to je ono što RFC 6901 propisuje, i tu nema izgubljene informacije: pointer se razrješava **nad dokumentom**, a jedan dokument na jednoj poziciji ne može biti i niz i objekat. Kad se tip promijeni, `W3.18` pravilo daje **jedan `replace` kontejnera** (`/items`), pa se indeks i ključ nikad ne pojavljuju kao lažni blizanci u istom diffu. To je i asertovano (`build-deterministic-diff.path-collisions.spec.ts`).

### 2.2 Legacy redovi

Redovi upisani prije ovog paketa imaju dot putanje. Prepoznaju se po **odsutnom vodećem `/`** i čitaju se tačno kako su ih stari čitači čitali — i u redakciji, i u planu primjene konfiguracije, i u frontend prikazu. Njihova unutrašnja dvosmislenost se **ne popravlja izmišljanjem escaping-a**: podatak je takav kakav je, a dokumentacija to kaže. Jedini rubni slučaj: dot putanja čiji je prvi ključ počinjao sa `/` čita se kao pointer — takav ključ je bio nerazlučiv i prije.

## 3. Regresija koju su uhvatili testovi (ne razmišljanje)

`buildSettingChangeLogDiff.redactDiffEntry` je poredio `entry.path !== 'value'`. Dok je putanja bila `value`, tajna postavka je bila redaktovana u `changes`. Sa `/value` poređenje **više nije pogodilo**: `before`/`after` snapshot je bio `[REDACTED]`, a `changes` je nosio **plaintext secret**.

Uhvatili su je postojeći testovi `settings.dependencies.spec.ts` i `install-smtp.service.spec.ts` („`changeLogs` ne sadrži tajnu"), koji su pali odmah nakon promjene formata. Popravka: poređenje ide kroz `readChangeLogPathTokens(entry.path)` → `['value']`, pa radi i za pointer i za legacy red. Isti prolaz je našao i `path: 'resetDependents'` u istom builderu — sada `joinChangeLogPath('', 'resetDependents')`.

Ovo je i razlog zašto paket mijenja **sve potrošače**, a ne samo builder: `change-log-redaction.ts`, `read-change-log-diff-entry.ts`, `build-config-apply-plan.ts` (`domainOfPath`), `list-change-logs.ts` (propušta `redactedPaths`) i frontend `changeLogDiffPath`.

## 4. Površina

- **Backend:** `change-log-path.ts` (nov), `build-deterministic-diff.ts`, `change-log-redaction.ts`, `read-change-log-diff-entry.ts`, `build-config-apply-plan.ts`, `build-setting-change-log-diff.ts`.
- **Validacija:** `readChangeLogDiffEntry` **odbacuje** putanju koja nije ispravan pointer (`~2`, goli `~`) umjesto da je prikaže — neispravan pointer ne imenuje nijedno mjesto. Pošto i write putanja prolazi kroz isti čitač (`assertChangeLogInvariants`), takav red se odbija **pri upisu**, a ne otkriva tek pri čitanju.
- **Frontend:** `changeLogDiffPath` dešifruje pointer u čitljiv oblik: root `$`, `a.b`, `items[0].name`, token koji sadrži tačku (pa bi se čitao kao ugniježđena putanja) se citira — `settings["private.auth.mode"]` — dok `~1`/`~0` dekodirani `/` i `~` ostaju nekvotovani jer separator prikaza je tačka, pa `a/b` ne može značiti `a` → `b`. Legacy dot putanje se prikazuju kako su zapisane. Time dvije promjene koje imenuju različita mjesta **nikad ne izgledaju isto**.
- **API:** oblik odgovora nepromijenjen (`changes[].path` je i dalje string); mijenja se **sadržaj** stringa, i to je jedina vidljiva promjena za klijenta.

## 5. Dokaz

- **`change-log-path.spec.ts` (11):** escaping/unescaping u ispravnom redu, round-trip kroz separator karaktere (`a.b`, `a/b`, `a~b`, `~1`, prazan token), dotted ključ ≠ ugniježđena putanja, `/` unutar ključa, prepoznavanje pointera i legacy oblika, odbijanje `~2`/golog `~`, legacy putanja bez validacije separatora, leaf token.
- **`build-deterministic-diff.path-collisions.spec.ts` (8):** dotted ključ i ugniježđena putanja kao **dva reda** (u oba smjera), `a/b` escaping, `~` escaping sa `~01`, array indeks vs numeric ključ bez konflacije, array→object kao jedan `replace`, prazan ključ (`/`) vs root (`''`), deterministički poredak pointera.
- **Dopunjeni postojeći:** `change-log-invariants.spec.ts` (+1: neispravan pointer je odbijen pri upisu), `read-change-log-diff-entry.spec.ts` (+3: odbačen neispravan pointer, prihvaćen ispravan i legacy, root), `change-log-redaction.spec.ts` (+2: dotted ključ se redaktuje po cijelom imenu, separator u `redactedPaths` je escapovan), `settings`/`routing`/`sla`/`install`/`config-versioning` diff asercije prevedene na pointer oblik bez slabljenja (npr. `toEqual([...])` umjesto `toContain` nigdje nije ublažen).
- **Frontend:** `change-log-diff-view.spec.ts` (+3: pointer bez separatora u labeli, citiranje tokena koji izgleda kao ugniježđena putanja, legacy dot putanja), `config-version-helpers.spec.ts` (+1: `/sla/rules` → `sla.rules`); cijeli frontend **490 fajlova / 1 994 testa** zeleno, `tsc -b` i `prettier --check` čisti.
- **Lokalno:** `change-log` **14 suite / 114 testova**, `config-versioning + tickets + change-log` **188 suite / 1 146 testova**, `settings + routing + sla + install` **146 suite / 667 testova** — sve zeleno; `tsc --noEmit` bez novih grešaka; `eslint` na izmijenjenim fajlovima čist.

## 6. Ograničenja (zapisana, ne prećutana)

1. Legacy redovi ostaju dvosmisleni — dotted ključ se u njima ne može razlučiti od ugniježđene putanje. Novi redovi su jednoznačni.
2. Token `0` ne nosi tip kontejnera; razlučivanje je nad dokumentom (RFC 6901), a ne u stringu putanje. Prikaz u frontendu zato koristi `[0]` za numerički token.
3. `pathFormat` marker i verzionisanje persisted JSON-a **nisu** dio ovog paketa — to je `BA-clog-11` (`W3.75` po novoj numeraciji). Do tada format prepoznajemo po obliku putanje.
4. Array semantika ostaje pozicijska (`BA-clog-07`, `W3.71`).
5. E2E acceptance nije pokrenut lokalno; gate je CI.
