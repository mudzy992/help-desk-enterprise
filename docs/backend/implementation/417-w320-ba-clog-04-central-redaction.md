# W3.20 — `BA-clog-04`: jedna redakcija za `before`, `after` i `changes`

**Datum:** 2026-12-04
**Nalaz:** [`BA-clog-04`](../audits/43-change-log.md#7-redaction-i-data-minimization) (P1, `change-log`)
**Veze:** audit 43 §7, §16 red 04; [`W3.19`](416-w319-ba-clog-03-recorder-invariants.md) (recorder invarijante), audit 137 (`BA-xcut-20`, log redakcija), `BA-clog-13` (dupliranje before/after), `BA-clog-16` (veličina/dubina diffa)

## 1. Nalaz

Modul je imao **tri** parcijalne redakcije i nijednu na mjestu gdje se piše:

| gdje | šta pokriva | šta ne pokriva |
| --- | --- | --- |
| `settings/settings.redaction.ts` (`redactIfSecret`) | vrijednost definicije koja je `visibility: 'secret'` | sve ostale module; ključ koji nije `value` |
| `tickets/safe-logging/format-safe-ticket-log.ts` (`redactConfidentialSnapshotFields`) | povjerljiv naslov/opis prema configu | formData, priloge, buduće callere |
| `common/logging/log-redaction.ts` (W1.7) | **log linije** (text, stack, URL) | JSON payload koji ide u bazu |

`recordChangeLog` je primao bilo koji `JsonValue`. Caller koji snapshottuje red sa `password`, `apiKey` ili `sessionToken` upisivao je tu vrijednost **tri puta** — u `before`, u `after` i u svakom `changes` zapisu — bez markera, bez registra i bez testa koji bi to primijetio. Redakcija je zavisila od toga da se svaki autor sjeti svoje.

## 2. Odluka: redigovati, ne odbiti

Audit nudi obje opcije („recorder treba odbiti forbidden key patterns" ili redigovati). Odabrano je **redigovanje na centralnom mjestu**, iz dva razloga:

1. **Odbijanje bi kvarilo legitimne mutacije.** Svaki `user.update` koji nosi `passwordHash` je poslovna operacija; ako recorder odbije red, korisnik ne može promijeniti ništa dok inženjer ne prepiše caller. Kazna za propust u miniranju podataka ne smije biti nedostupnost.
2. **Red ostaje istinit.** Vrijednost postaje `[REDACTED]`, a putanja se pamti u `redactedPaths`. Čitalac vidi *da* se tajno polje promijenilo i *koje* je — ne vidi vrijednost. Odbijen red ne bi rekao ni to.

Zato nema novog koda greške: nema nove greške. `redactedPaths` je opcionalan i pojavljuje se samo kad je nešto redigovano, pa običan red ne raste za polje koje je uvijek prazno.

## 3. Jedan rječnik, dva pisca

`common/redaction/sensitive-value-policy.ts` je sada jedini izvor:

```ts
export const redactedValue = '[REDACTED]';
export const pseudonymizedValue = '[PSEUDONYMIZED]';
export const secretKeyPattern = /…/i;
export const directIdentifierKeyPattern = /…/;
export const sensitiveKeyCatalog: readonly string[]; // konkretna imena, ugovor za test
```

`audit-event-policy.ts` više ne drži svoju kopiju regexa i markera — uvozi ih i izlaže pod starim imenima (`auditRedactedValue`, `auditSecretKey`), pa se ponašanje audit loga nije promijenilo, ali dvije liste više ne mogu divergirati. `change-log-redaction.ts` koristi isti rječnik.

`isSecretKey` je **deny-lista imena polja**, ne skener sadržaja: čita `password`/`apiKey`/`sessionToken`, ne traži JWT u slobodnom tekstu. Skeniranje proze ostaje u `common/logging`, jer ono čita tekst, a ne polja.

Namjerno je preširoka: `tokenCount` se takođe rediguje. Skriven brojač košta manje od procurelog tokena; to je zapisana smjernica kompromisa, ne slučajnost (`sensitive-value-policy.spec.ts`).

## 4. Gdje se redakcija izvršava

```ts
// record-change-log.ts
const command = assertChangeLogInvariants({
  ...input,
  diff: redactChangeLogDiff(input.diff).diff,
});
```

Prije validacije i prije `create`, dakle **prije upisa, ne pri čitanju**. Redoslijed je namjeran: invarijante iz W3.19 gledaju oblik reda, a redigovana vrijednost je i dalje istog oblika (`[REDACTED]` nije prazan string), pa se pravila ne mijenjaju.

`redactChangeLogDiff` prolazi tri površine:

- `before` i `after` — rekurzivno kroz objekte i nizove;
- `changes` — zadnji segment `path`-a je ključ, pa `path: 'password'` rediguje vrijednost bez obzira na to što je snapshot već prošao kroz istu funkciju;
- `redactedPaths` — sortirana, deduplirana lista putanja (nikad vrijednosti).

Op-zapis zadržava svoj oblik: `add` i dalje nema `before`, `remove` nema `after` (W3.17), `replace` ima obje strane (W3.18).

## 5. Registar po tipu entiteta

Centralna deny-lista hvata samo ono što se zove kao tajna. Povjerljiv tekst tiketa i tajna vrijednost postavke se tako ne zovu, pa ih rediguje domen prije recordera. `change-log-redaction-policy.ts` zapisuje **gdje**:

| entity type | rediguje | polja |
| --- | --- | --- |
| `setting` | `settings-visibility` (`redactIfSecret`) | `value` |
| `ticket` | `ticket-confidential-policy` (`redactConfidentialSnapshotFields`) | `title`, `description` |
| ostalih 11 | `central-only` (deny-lista) | — |

`getChangeLogRedactionPolicy` vraća `central-only` za nepoznat tip, pa novi entity type ne može „proklizati" — ili uđe u tabelu, ili svjesno zavisi samo od deny-liste. Spec čita izvor i pada ako politika tvrdi da je polje redigovano negdje gdje poziv ne postoji.

## 6. Dokaz

| spec | šta dokazuje | testova |
| --- | --- | --- |
| `common/redaction/sensitive-value-policy.spec.ts` | svako ime iz kataloga je prepoznato; varijante (`API-KEY`, `api_key`, `client_secret`, `authHeader`); obična polja nisu tajne; prihvaćen false positive (`tokenCount`) | 7 |
| `change-log/change-log-redaction.spec.ts` | 18 tajnih imena × (`before`+`after`+`changes`), plaintext nigdje u serijalizovanom redu; obična polja netaknuta i dalje opisuju promjenu; ugniježđeni objekt/niz; op-oblik sačuvan; dedup + sort putanja | 23 |
| `change-log/change-log-redaction-policy.spec.ts` | svaki entity type ima politiku; fallback; politika pokazuje na stvarni kod (settings `loggedValue`, tickets `redactConfidentialSnapshotFields`) | 5 |
| `settings/settings.change-log-redaction.spec.ts` | **iterira registar** — svaka `visibility: 'secret'` definicija kroz pravi builder: plaintext nije nigdje, marker jeste; create isto; ne-tajna postavka ostaje čitljiva | 23 |
| `change-log/change-log-invariants.integration.spec.ts` (+1) | stvarni PostgreSQL: `apiKey` u redu nikad nije plaintext, `[REDACTED]` jeste, `redactedPaths` je `['apiKey']` | 5 |

Ukupno: `jest src/modules` **1006 suite / 6239 testa**, `jest src/common` (uključuje novi policy spec) — zeleno, bez izmjene postojećih očekivanja. To je i mjera da katalog nije preširok: nijedan od 6.239 testova nije očekivao tajnu u change logu.

## 7. Granica

- **Veličina, dubina, broj čvorova, ciklusi** diffa → `BA-clog-16`. Ova politika ne dodaje limite; rekurzija prati isti ulaz koji canonicalizer već prolazi.
- **`before`+`after`+`changes` dupliranje** (i poslije redakcije: marker se ponavlja) → `BA-clog-13`.
- **Correlation ID** → `BA-clog-14`; **actor klasifikacija** → `BA-clog-18`.
- **PII (email, telefon, IP) se ne pseudonimizuje centralno.** Change log je poslovni zapis „ko je šta promijenio" koji se čita pod scope autorizacijom; maskiranje `displayName`/`email` bi učinilo historiju tiketa netačnom („dodijeljeno na `[PSEUDONYMIZED]`") bez stvarne koristi, jer identifikatori u redu služe upravo atribuciji. PII se minimizuje tamo gdje nastaje: tiket povjerljiva politika i `visibility` registar postavki — a tabela §5 čini to vidljivim po tipu entiteta umjesto implicitnim.
- **Redakcija pri čitanju po vieweru** → `BA-clog-10` (read contract).

## 8. Bez migracije

`redactedPaths` živi unutar postojećeg JSON payloada; nema nove kolone, indeksa ni check constrainta, pa nema Prisma migracije ni promjene `expectedSchemaMigration`. Stari redovi ostaju čitljivi (polje je opcionalno), a `readChangeLogDiff` ga prosljeđuje samo ako je niz stringova.
