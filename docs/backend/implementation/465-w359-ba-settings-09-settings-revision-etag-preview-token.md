# W3.59 — `BA-settings-09`: revizija, ETag i token pregleda zatvaraju „zadnji piše“ prozor

**Datum:** 2027-02-03
**Nalaz:** [`BA-settings-09`](../audits/07-settings.md#ba-settings-09--last-write-wins-bez-očekivane-verzije) (last-write-wins nema revision/ETag, P2)
**Veze:** [`W3.25`](422-w325-ba-settings-02-cluster-atomic-configuration.md) (monotonska `ConfigRevision`), [`W3.26`](423-w326-ba-settings-03-serialized-configuration-writes.md) (`expectedRevision` + zapis pod lockom), [`W3.57`](463-w357-ba-settings-07-settings-request-correlation.md) (`requestId`), [`W3.58`](464-w358-ba-settings-08-dependent-reset-history.md) (reset zavisnih ima svoj zapis), paket 5.3.3 (D7: pregled resetovanja)
**Migracija:** **nema** — revizija je postojeći red `ConfigRevision` (`W3.25`).

## 1. Defekt

Server je **imao** mehanizam (`W3.26`: `expectedRevision` u tijelu, provjera pod lockom), ali klijent nije
imao odakle da ga uzme: `GET /settings` nije vraćao nikakvu verziju, pa je svaki save bio bezuvjetan i
„zadnji piše“ je bio jedino ponašanje koje je ekran mogao proizvesti. Zavisno od toga:

- dva administratora koja otvore isti ekran u istoj minuti tiho gaze odluku onoga koji je prvi sačuvao —
  niko od njih dvojice ne vidi da je njegova izmjena izgubljena;
- `GET /settings/dependents` je vraćao **golu listu**; između pregleda („isključivanjem ovoga resetuju se
  ova četiri ključa“) i klika na potvrdu plan se mogao promijeniti, a save je izvršio **novi** plan — onaj
  koji administrator nikad nije vidio. Najgori oblik: potvrda je tačna za plan A, a izvršava se plan B.

## 2. Rješenje

Tri stvari koje zajedno zatvaraju prozor, svaka na svom nivou.

### 2.1 Revizija putuje uz čitanje (`ETag`)

`GET /settings` sada postavlja `ETag: W/"settings-<rev>"` uz `Cache-Control: no-store`; tijelo **ostaje**
isti niz koji ekran već parsira. Za klijente koji ne čitaju zaglavlja (proxy, CLI, skripta) postoji
`GET /settings/revision` → `{ revision, etag }`.

ETag je **weak** (`W/`): dva odgovora sa istom revizijom su zamjenjive za pitanje „da li se konfiguracija
pokrenula?“, a revizija — ne bajtovi tijela — je ono što API garantuje. `no-store` je tu jer bi keširani
`ETag` uz svjež body bio laž: revizija i stanje moraju putovati zajedno.

### 2.2 `If-Match` na upisu, uz `expectedRevision` u tijelu

`PUT /settings` i `PUT /settings/batch` primaju `If-Match`. Zaglavlje **pobjedjuje** (to je HTTP
mehanizam, i proxy ga može postaviti bez diranja tijela); ako su oba prisutna i **ne slažu se**, zahtjev je
dvoznačan i odbija se — 400 `SETTINGS_PRECONDITION_INVALID` — umjesto da se tiho odabere jedno.
`If-Match: *` je, po RFC 9110, izričit zahtjev „bilo koja trenutna verzija“: to je staro ponašanje, ali sada
**napisano**, a ne pretpostavljeno. Vrijednost koja se ne može pročitati kao settings ETag je greška, ne
zanemarivanje — zanemarivanje bi od pokvarenog preduslova napravilo last-write-wins.

Neslaganje revizije i dalje daje `409 SETTINGS_CONFIG_STALE` sa `expectedRevision`/`actualRevision` i
`retryable: true`, bez ijednog upisanog reda (`W3.26`, nepromijenjeno).

### 2.3 Token pregleda veže **plan** koji je potvrđen

`GET /settings/dependents?key=` vraća envelope:

```json
{ "items": [ … ], "revision": 42, "token": "eyJ2IjoxLCJrIjoi…" }
```

Token je base64url JSON `{v,k,a,r,h}`: verzija, **ključ** čije je isključivanje pregledano, **akter** koji
ga je potvrdio, **revizija** na kojoj je pregledan i `h` — sha256 (base64url) nad **sortiranom** listom
`[key, action, value]`. Sortiranje je namjerno: digest opisuje *skup* promjena, ne redoslijed kojim ih je
plan proizveo; vrijednosti su dio digesta jer plan koji resetuje iste ključeve na **druge** vrijednosti je
druga stvar za potvrdu.

Token **nije potpisan** i ne treba da bude: to je capability, ne tajna. Server mu nikad ne vjeruje —
unutar transakcije, pod istim lockom koji štiti upis, **ponovo izračuna plan** iz trenutnog stanja i odbija
upis ako se ne poklapa:

| situacija | odgovor | upisano |
|---|---|---|
| revizija se pomjerila | `409 SETTINGS_PREVIEW_STALE`, `details.reason = revision_changed`, `retryable: true` | ništa |
| plan se promijenio (drugi ključevi/akcije/vrijednosti) | `409 SETTINGS_PREVIEW_STALE`, `details.reason = plan_changed` | ništa |
| token je od drugog ključa / drugog aktera / bez `resetDependents: true` | `400 SETTINGS_PREVIEW_INVALID` (`reason`: `key_mismatch` / `actor_mismatch` / `reset_not_confirmed`) | ništa |
| token nečitljiv (charset, JSON, verzija, polja, dužina > 2048) | `400 SETTINGS_PREVIEW_INVALID` (`reason`: `token_*`) | ništa |

Zato krivotvorenje nema efekta osim što pada — i zato nema ključa koji se konfiguriše ili rotira.

Provjera je u `persistSettingValues`, **nakon** što je plan preračunat iz zaključanog stanja i **prije**
prvog reda. To je jedina pozicija na kojoj tvrdnja „stale pregled nikad ne izvrši drugačiji plan“ ima
smisla: ranije bi provjeravala stanje koje se još može promijeniti, kasnije bi već bilo upisano.

`GET /settings/dependents` bez aktera odbija se sa `SETTINGS_PREVIEW_INVALID` (`actor_required`):
pregled bez vlasnika ne može niko potvrditi, pa nema smisla izdavati token.

### 2.4 Frontend: verzija se čita, pamti i vraća

`useSettingsRegistry` sada čita `{ entries, revision }` (`ETag` uz tijelo) i **svaki** save iz tog ekrana
nosi `expectedRevision`. Dok traje pregled zavisnih, `SettingDetailDialog` i SMTP kartica drže token i
reviziju pregleda; potvrda šalje token dalje, a nakon upotrebe (ili zatvaranja) ga brišu — token vrijedi za
**jedan** plan. Poruke za `SETTINGS_PREVIEW_STALE` / `SETTINGS_PREVIEW_INVALID` /
`SETTINGS_PRECONDITION_INVALID` postoje u oba jezika i kažu „osvježite i potvrdite ponovo — ništa nije
sačuvano“, jer „provjerite unos“ bi bio pogrešan savjet: unos je ispravan, svijet se pomjerio.

## 3. Dokaz

**`settings/settings-concurrency.spec.ts` — 15 testova:** ETag format i parsiranje (`W/"settings-7"`,
`"7"`, `*` → bez preduslova, smeće → 400 `precondition_invalid`); zaglavlje pobjedjuje tijelo; neslaganje
zaglavlja i tijela → 400; stale revizija → `CONFIG_STALE` sa `actualRevision` i bez upisa; token
round-trip (verzija, ključ, akter, revizija, digest); digest ne zavisi od redoslijeda ali zavisi od
vrijednosti; stale revizija → `SETTINGS_PREVIEW_STALE`/`revision_changed`; izmijenjen plan →
`plan_changed`; token drugog ključa, drugog aktera, bez `resetDependents`, istekao/predug/neispravan
charset → `SETTINGS_PREVIEW_INVALID`; **nijedan** od odbijenih scenarija ne ostavlja vrijednost, change-log
red ni realtime događaj; `GET /settings/dependents` vraća envelope sa tokenom i odbija anonimnog aktera.

**`settings/settings-preview-revision.integration.spec.ts` (PostgreSQL) — 2 testa:** dva Prisma klijenta rade
istovremeni save sa istom revizijom (`Promise.allSettled`) → tačno jedan commit i jedan
`SETTINGS_CONFIG_STALE`, revizija se pomjerila za **jedan**; stale pregled (plan promijenjen između
`GET dependents` i `PUT`) → nema novog reda i nema change-log zapisa resetovanih ključeva.

**Frontend:** `services/settings-api.revision.spec.ts` (7 — ETag parsiranje, envelope, `If-Match` uz
reviziju u tijelu, izostanak preduslova bez revizije, token u batch-u, raspakivanje envelope);
`use-settings-registry.spec` +3 (revizija na svakom save-u, token se prosljeđuje nepromijenjen, `409`
`SETTINGS_PREVIEW_STALE` → poruka); `setting-detail-dialog.spec` +2 (potvrđen plan nosi svoj token; bez
zavisnih nema tokena). Frontend suite **2018 prošlo** (493 fajla), `tsc -b`, `eslint .`,
`prettier --check .`, `i18n:check` čisti.

**Backend širi suite:** `settings` + `change-log` + `cli` — **656 prošlo / 39 preskočeno** (90 suita).

## 4. Deploy i ponašanje

- **Bez migracije.** Revizija je postojeći red `ConfigRevision`, bumpovan u istoj transakciji (`W3.25`).
- **Kompatibilnost:** tijelo `GET /settings` je nepromijenjeno; `GET /settings/dependents` **mijenja
  oblik** (lista → envelope) — jedini potrošači su ovaj frontend i njegovi testovi, oba ažurirana u istom
  paketu. Bez `If-Match`/`expectedRevision` upis radi kao prije (to je `If-Match: *` po ponašanju) — stari
  klijent ne pada, samo ostaje bez zaštite dok se ne ažurira.
- **`If-Match` i keš:** `Cache-Control: no-store` je obavezan dio ugovora; keširani `ETag` uz svjež body
  bio bi lažna revizija.
- **Cijena:** jedan dodatni `SELECT` revizije po `GET /settings` i po pregledu zavisnih; provjera tokena
  ne radi nijedan upit (plan je već proračunat u transakciji).
- Token nosi aktera i ključ **u čitljivom obliku** (base64url, ne šifra). To je namjerno: token nije
  tajna, a čitljivost znači da se iz loga može vidjeti koji je plan potvrđen. Ne sadrži vrijednosti
  postavki — samo digest.

## 5. Verifikacija

```
npx jest src/modules/settings/settings-concurrency.spec.ts --maxWorkers=1          # 15/15
PRIVACY_IT_DATABASE_URL=… npx jest src/modules/settings/settings-preview-revision.integration.spec.ts --maxWorkers=1
npx jest src/modules/settings src/modules/change-log src/cli --maxWorkers=1        # 656 prošlo
npx eslint src/modules/settings src/modules/change-log src/cli
NODE_OPTIONS=--max-old-space-size=4096 npx tsc -b
NODE_OPTIONS=--max-old-space-size=3072 npx nest build
npm run wiring:check && npm run db:validate && npm run db:migration-policy:check && npm run test:integration-harness
cd frontend && npx tsc -b && npx eslint . && npx prettier --check . && npm run i18n:check && npx vitest run
```
