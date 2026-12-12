# W3.89 — `BA-settings-10`: jedna centralna granica veličine za svaki ključ, string i broj

**Datum:** 2026-10-29
**Nalaz:** [`BA-settings-10`](../audits/07-settings.md#ba-settings-10--centralni-size-budget-nije-potpun) (Key/string/JSON vrijednosti nemaju jedinstvene centralne size granice, P3)
**Veze:** [`W3.56`](462-w356-ba-settings-06-redaction-sentinel.md) (vrijednost se ne vraća u grešci), [`W3.24`](421-w324-ba-settings-01-secret-envelope-encryption.md) (tajna u `AppSetting.value`), [`W3.80`](466-w380-ba-clog-16-change-log-diff-budget.md) (change-log ima svoj budžet — ovaj ga hrani)
**Migracija:** **nema** — granice su u kodu; `AppSetting.value` ostaje `Json`.

## 1. Defekt

Veličina jedne postavke zavisila je od toga kroz koja vrata je vrijednost ušla:

| vrata | stanje prije |
| --- | --- |
| `key` (DTO) | samo `MinLength(1)` — ključ od 100 KB prolazi validaciju |
| string vrijednost | **nijedna** centralna granica; `MaxLength` nije postojao nigdje na tom putu |
| `AppSetting.value` | Prisma `Json`, bez ograničenja na nivou šeme |
| broj | `NaN` odbijen, ali `Infinity`/`-Infinity` **prolazili** |
| JSON / PEM | nisu se razlikovali od običnog teksta, pa nisu imali ni svoju granicu |
| HTTP body | 512 KB (`main.ts`) — ali to je granica **jednog zahtjeva**, ne vrijednosti; CLI import, install profil i config-version snapshot ne prolaze kroz nju |

Posljedica nije bila teoretska: privilegovani ili kompromitovani writer mogao je upisati megabajt u jedan ključ, a taj teret onda nose red u bazi, svaki snapshot, svaki change-log diff i svaki realtime payload — trajno. `Infinity` je uz to ulazio u izračune pragova i rokova bez ikakve greške.

## 2. Rješenje

### 2.1 Jedno mjesto koje odgovara na „koliko smije biti veliko"

`settings-value-budget.ts` je jedini autoritet. Granice su po **vrsti sadržaja**, ne po ključu — definicija kaže *kakav je to tekst*, a budžet se izvodi:

| `contentKind` | `maxChars` | `maxBytes` | tipičan sadržaj |
| --- | ---: | ---: | --- |
| `text` (default) | 4.096 | 8.192 | imena, URL-ovi, filteri, CSV liste |
| `json` | 65.536 | 196.608 | JSON registri i mape (e-mail templates, OU overrides, redaction patterns) |
| `pem` | 32.768 | 32.768 | certifikat + privatni ključ (ASCII) |

Zašto `json` i `pem` nisu „text sa većim brojem": najveći isporučeni default u repozitorijumu je serijalizovani registry e-mail templatesa od **~20,5 KB** — 5× iznad text budžeta. Bez vrste sadržaja taj default bi pao na prvoj validaciji, ili bi text budžet morao biti toliko visok da ne štiti ništa. Sada definicija koja legitimno drži više **mora to reći**, i to je provjereno testom.

`maxBytes` namjerno **nije** `4 × maxChars`: to je granica koja stvarno hvata string od 3 bajta po znaku — oblik koji „nevin" preveliki tekst zauzme kad ga neko dopuni. 4.096 znakova `€` je 12.288 bajta i pada, iako je po broju znakova unutar limita.

### 2.2 Redoslijed provjere

`validateSettingValue` sada radi: **tip → budžet → `assertValue`**.

- **Budžet prije `assertValue`** jer je budžet jedno pravilo za sve ključeve, a `assertValue` je per-definicija; tako `Infinity` ne zavisi od toga da li se neko sjetio range-checka.
- **Prije transakcije**, jer `planSettingWrites` validira plan prije otvaranja transakcije — prevelika vrijednost ne ostavlja pola batch-a upisanog.
- **Na svim vratima**: `PUT /settings`, `PUT /settings/batch`, CLI (`apply-settings`), install profil, install markeri i config-version import idu kroz istu funkciju, pa nijedan writer ne može zaobići granicu.

`NaN` je premješten iz „nije broj" u centralni budžet: `typeof NaN === 'number'`, pa je jedino pitanje bilo **gdje** ga odbiti. Sada `NaN`, `Infinity` i `-Infinity` dijele jedan kod i jednu poruku (`must be a finite number within ±9007199254740991`), a vrijednosti van `Number.MAX_SAFE_INTEGER` se odbijaju jer ih JavaScript više ne može tačno uporediti ni vratiti.

### 2.3 Ključ: 400 o ključu, ne 404 o nepoznatom ključu

`key` dobija `@MaxLength(128)` u oba DTO-a (odgovor je validacijski 400 prije nego se servis konstruiše) **i** centralnu provjeru u `planSettingWrites` prije `registry.requireDefinition`. Drugo je za puteve bez DTO-a (CLI, install, import): bez njega bi preveliki ključ završio kao „nepoznat ključ" (404) i poslao klijenta da traži grešku u registru. Najduži stvarni ključ danas ima 73 znaka.

### 2.4 Šta poruka smije reći

Odbijena **vrijednost se nikad ne vraća** — za `secret` je to credential, a za ostale ključeve upravo payload koji je bio prevelik. Putuju samo veličine i limiti (`actualChars`/`actualBytes` u `details`), jer je to dio koji pomaže da se unos ispravi.

### 2.5 Šta paket ne dira

- Nema migracije: `AppSetting.value` ostaje `Json`, nijedna kolona se ne mijenja.
- Nema promjene ruta ni tijela odgovora; novi kod greške `SETTING_VALUE_TOO_LARGE` ide kroz postojeći `mapSettingsError` → **400**.
- Globalni body limit od 512 KB (`main.ts`) ostaje kakav jeste; budžet po vrijednosti je ono što važi i van HTTP-a.

## 3. Dokazi

| provjera | rezultat |
| --- | --- |
| `settings-value-budget.spec.ts` (nov) | **17 testova** |
| `npx jest src/modules/settings src/modules/config-versioning src/modules/install src/cli` | **950 prošlo / 0 palo** (40 skipped) |
| `tsc` / `lint` | 0 novih grešaka / 0 error |
| findings / Val 3 | **698 — 462 zatvoreno / 236 otvoreno**; Val 3 **82/86** |

Testovi tvrde ponašanje, ne konstante:

1. **Ključ** na 128 znakova prolazi, 129 pada sa `SETTING_VALUE_TOO_LARGE`; preveliki ključ kroz `planSettingWrites` daje **400 o ključu**, nikad „Unknown setting key".
2. **DTO** odbija 129-znakovni ključ (`maxLength`) i u single i u batch obliku, prije servisa.
3. **String** na granici prolazi, preko nje pada; **bajtovi** su ti koji padaju kod 3-bajtnih znakova iako broj znakova staje.
4. **`contentKind`** podiže plafon: isti 20+ KB JSON prolazi kao `json` i pada kao `text`.
5. **Najveći isporučeni default** (registry e-mail templatesa, ~20,5 KB) prolazi svoj budžet — dokaz da granica ne lomi stvarne podatke.
6. **PEM** lanac certifikata + ključ (~5 KB) prolazi, 40.000 znakova pada.
7. **Ne vraća se vrijednost**: poruka i `details` za preveliki secret ne sadrže nijedan znak payloada, samo veličine.
8. **Brojevi**: `Infinity`, `-Infinity`, `NaN` padaju centralno i bez `assertValue`; `MAX_SAFE_INTEGER` prolazi, `+1` ne; definicija zadržava svoj range-check i njegova poruka se i dalje vidi.
9. **Boolean** ostaje netaknut; `'true'` i dalje pada kao tip.
10. **Registry-wide**: svaki ključ unutar 128, svaki isporučeni default unutar svog budžeta, `contentKind` samo na string definicijama i samo poznatih vrsta, i tačna lista sedam `json` + jedne `pem` definicije (da budući ključ ne padne tiho na `text`).

## 4. Acceptance

| zahtjev audita | gdje je ispunjen |
| --- | --- |
| globalni key/string/body budžet | §2.1 (key 128, text/json/pem tabele) + postojeći 512 KB body limit |
| specijalni PEM/JSON limiti po definiciji | §2.1: `contentKind` na 8 definicija (7 `json`, 1 `pem`) |
| finite-number provjera | §2.2: `NaN`/`±Infinity`/van `MAX_SAFE_INTEGER` centralno |
| preveliki key/string/PEM/JSON i non-finite broj padaju kontrolisanim 400 prije transakcije | §2.2 (redoslijed, `planSettingWrites` prije transakcije) + §3 testovi 1–3, 6, 8 |
