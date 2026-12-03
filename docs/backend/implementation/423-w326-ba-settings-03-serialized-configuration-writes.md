# W3.26 — `BA-settings-03`: postavke koje jedna drugu uslovljavaju pišu se jedna po jedna

**Datum:** 2026-12-05
**Nalaz:** [`BA-settings-03`](../audits/07-settings.md#ba-settings-03--dependency-invariant-nije-concurrency-safe) (P1, `settings`)
**Veze:** audit 07 §5, §11 red 03; [`W3.25`](422-w325-ba-settings-02-cluster-atomic-configuration.md) (revizija koju ovaj paket pretvara u bravu i u CAS broj)

## 1. Nalaz

Dependency gate (`Paket 5.3.3`, D7) je bio tačan **unutar jedne transakcije**: pročita cijelu tabelu, projektuje finalni state, provjeri ga i, ako je potrebno, rollbackuje. Ono što nije pokrivao je da se između čitanja i commita u tabelu upiše nešto što taj state čini netačnim.

Dvije postavke koje se uslovljavaju su **dva različita reda**, pa PostgreSQL ne vidi write conflict i nema razloga da bilo šta zaustavi:

```
A: parent = off   (+ reset dependenta)      B: dependent = on
   read state: parent=on, dependent=off        read state: parent=on, dependent=off
   commit: parent off, dependent off           commit: dependent on
                                          -> parent off, dependent on   (invarijanta pukla)
```

Posljedica nije kozmetička: uključena integracija ili sigurnosna funkcija bez svog parenta (credential, provider, modul) — fail-open ili fail-closed, zavisno od koda koji je čita.

## 2. Odluka: jedna brava, pa provjera

W3.25 je već uveo red `ConfigRevision` koji **svaki** settings upis dodiruje. Taj red je sada i brava:

```sql
SELECT "revision" FROM "ConfigRevision" WHERE "id" = 'settings' FOR UPDATE
```

`lockSettingsWrites(transaction)` se izvršava kao **prva** naredba transakcije, prije `readState`. Time:

- writers postaju red — drugi čita ono što je prvi commitovao, pa njegova finalna provjera opisuje stvarnu tabelu;
- brava je nad **cijelim config domenom**, što je nadskup od „transitive dependency closure" iz audita: nije potrebno izračunavati koji su ključevi u zatvaranju, jer ih sve pokriva isti red;
- deadlock je nemoguć po konstrukciji — postoji tačno jedan red koji se zaključava, pa ne postoji kružno čekanje.

Cijena je serijalizacija svih administratorskih upisa postavki. To je namjerno: to su rijetke, čovjekom pokrenute radnje, a alternativa je da dva ekrana tiho naprave nevažeću konfiguraciju.

## 3. Odluka: revizija kao CAS, `CONFIG_STALE`

Brava rješava invarijantu, ali ne kaže klijentu da je njegova odluka donesena na zastarjelom stanju. Zato `PersistSettingValuesOptions` dobija `expectedRevision`, koji se provjerava **pod bravom**, ne prije transakcije:

```ts
const { revision: current } = await lockSettingsWrites(transaction);
if (options.expectedRevision !== undefined && options.expectedRevision !== current) {
  throw createConfigStaleError({ expectedRevision, actualRevision: current, retryable: true });
}
```

- `409 ConflictException`, kod `CONFIG_STALE`, `details: { expectedRevision, actualRevision, retryable }`.
- Ništa nije upisano: nema reda, nema change loga, revizija stoji.
- Poruka kaže „osvježi i pokušaj ponovo", a ne „provjeri unos": unos je bio tačan kada je pročitan. Zato i nije 400.
- Revizija se **vraća** u odgovoru upisa (`revision`), pa ekran ima šta poslati nazad. Čitanje trenutne revizije preko API-ja ostaje `BA-settings-09`.
- Frontend mapira kod na `errors.configStale` (bs/en).

## 4. Odluka: retry samo za prave konflikte

`runSettingsTransaction` pokušava **dva** puta i to samo za `P2034` / `40001` / `40P01` (write conflict, serialization failure, deadlock). Druga greška se ne ponavlja — petlja bi pretvorila trajni problem u sporo 500. Ako konflikt ostane i poslije drugog pokušaja, to je `CONFIG_STALE` sa `retryable: true`, nikad sirovi 500.

`SettingsError` (npr. `SETTING_DEPENDENCY_UNMET`) se nikad ne retry-ja: to nije trka, to je odbijen zahtjev.

## 5. Dokaz

| nivo | fajl | šta pokriva |
| --- | --- | --- |
| unit | `settings-write-lock.spec.ts` (4) | brava je prva naredba i koristi `FOR UPDATE`; `$queryRaw` se zove **na** transakciji (receiver), nikad kao slobodna funkcija; hladna baza prvo upiše red pa zaključa; bez raw SQL je no-op (in-memory double) |
| unit | `settings-transaction.spec.ts` (4) | prepoznaje `P2034`/`40001`/`40P01` i tekstove, ne i obične greške; jedan retry; trajni konflikt → `CONFIG_STALE retryable`; `SettingsError` se ne retry-ja |
| unit | `settings-concurrency.spec.ts` (4) | brava se uzima **prije** čitanja stanja; zastarjela revizija ne mijenja ništa (ni red, ni reviziju, ni change log); aktuelna prolazi i vraća novu reviziju; 409 + `CONFIG_STALE` |
| integracija | `settings-concurrency.integration.spec.ts` (PostgreSQL, dvije konekcije) | **matrica iz acceptance-a**: dva pisca sa istom revizijom → tačno jedan commit; parent-off + dependent-on bez revizije → stanje na kraju valjano; tri pisca → revizija raste tačno za broj commitova |
| frontend | `map-api-error` + `common.json` (bs/en) | `CONFIG_STALE` ima svoju poruku, ne generički 409 |

Testovi prije ovog paketa (`settings.dependencies.spec.ts`, `plan-dependent-resets.spec.ts`, install i restore) prolaze nepromijenjeni — brava je no-op tamo gdje nema raw SQL-a, a gate se nije mijenjao.

## 6. Dvije greške koje je smoke našao u ovom paketu

Perf smoke je pao na koraku čarobnjaka, i to je bilo tačno: `/install/login-provider` je vraćao **500**.

1. **`$queryRaw` pozvan kao slobodna funkcija.** Prva verzija `lockSettingsWrites` je uzimala `transaction.$queryRaw` u lokalnu varijablu i zvala je kao tag. U Prisma klijentu je to metoda prototipa koja koristi `this` (`_createPrismaPromise`), pa se bez receivera ruši. Unit testovi to nisu vidjeli jer je double imao običnu funkciju; integracija nije stigla da se izvrši prije mergea. Sada svaki poziv ide kroz `Reflect.apply(candidate, transaction, [...])`, a `settings-write-lock.spec.ts` ima test koji baca ako `this` nije transakcija.
2. **Drugi `AppSetting` upit po zahtjevu.** W3.25 je kritične ključeve čitala svojim `findMany`-jem pored listinga: tačno, ali +1 upit na svaki zahtjev koji primjenjuje politiku. Smoke: `avg db_queries_per_request=3.04` prema budžetu `2.1` (`/tickets` je pokazivao `SELECT:AppSetting, SELECT:AppSetting`). Sada `readFreshListingValue` **progura listing zahtjeva da bude svjež** i odgovara iz njega. Druga greška se krila u prvom pokušaju popravke: svježi read je *odbacivao* shared listing, pa su svi ostali zahtjevi do sljedećeg hita plaćali svoj — jedan svjež read na svaki admin-mutation pretvorio se u +1 upit po zahtjevu (`/tickets` 2 -> 3). Sada se svježi listing **objavljuje** u shared cache (uz novi TTL), pa mutation plaća svoj jedan upit, a ostali i dalje čitaju iz cachea — i to iz novijeg stanja nego prije. Svježina je pritom jača nego u W3.25 (cijeli listing, ne samo osam ključeva). Dokazi: `settings-critical-snapshot.spec.ts` (svježina uz TTL od 5 s, jedan upit, obični readovi koriste isti snapshot) i `settings-snapshot.spec.ts` (tri ključa, jedan upit).

3. **`private.install.completedAt` na listi kritičnih ključeva.** Globalni `InstallSetupGuard` čita ga na **svakom** HTTP zahtjevu, pa je „svježe po zahtjevu" značilo jedan `findMany` po zahtjevu u cijeloj aplikaciji — čak i poslije popravke iz tačke 2, `/tickets` je ostao na tri upita umjesto dva i budžet na 3,04. Latch je jednosmjeran: zastarjela vrijednost može biti samo „nije završeno", a to je fail-closed (503 dok instalacija ne legne), nikad dozvola. Zato je ključ skinut sa liste i ostaje na običnom TTL-u; lista kritičnih ključeva sada je sedam enforcement ključeva, i svaki od njih čita se na putu koji **odlučuje** (read-only interceptor na mutacijama, prijava, CAPTCHA), ne na svakom zahtjevu.

Ono što smoke **nije** mogao pokriti jesu integracioni specovi: posljednji run prije mergea ih je preskočio, pa je greška prošla. Zato su oba fajla sada u `scripts/run-isolated-integration.mjs`.

## 7. Deploy

**Nema nove migracije.** Tabela `ConfigRevision` je iz W3.25 (`20271205100000_w325_config_revision`); ovaj paket samo koristi njen red kao bravu i kao broj za CAS.

## 8. Šta ostaje otvoreno

- `BA-settings-04` (`readOnly` nije server-side pravilo), `-06` (`[REDACTED]` kao prava vrijednost), `-07`, `-08`, `-09` (revizija/ETag na API-ju — `revision` u odgovoru upisa je samo prvi korak), `-10`, `-11`.
- Brava je globalna po domenu, ne po ključu: dva nepovezana upisa se čekaju. Ako to postane mjerljivo, sljedeći korak je brava po kategoriji (`settings.category.<id>`), ali to je optimizacija, ne tačnost.
- `expectedRevision` je opcioni: stariji klijenti i dalje rade, ali bez CAS-a (samo sa bravom). Ekrani će ga početi slati kad `-09` izloži čitanje revizije.
