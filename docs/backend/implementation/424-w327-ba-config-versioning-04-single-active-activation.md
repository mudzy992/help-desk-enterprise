# W3.27 — `BA-config-versioning-04`: tačno jedna ACTIVE verzija, i to ne slučajno

**Datum:** 2026-12-06
**Nalaz:** [`BA-config-versioning-04`](../audits/30-config-versioning.md#ba-config-versioning-04--paralelna-aktivacija-nema-lockcas-ni-db-invariant-jednog-active-reda) (P1, `config-versioning`)
**Veze:** audit 30 §13–14; [`W3.26`](423-w326-ba-settings-03-serialized-configuration-writes.md) (isti `CONFIG_STALE`, ista disciplina zaključavanja)

## 1. Nalaz

Aktivacija je čitala sve odluke **izvan** transakcije, a pisala ih unutra:

```ts
const record = await repository.findById(id);            // status, snapshot
const previousActive = await repository.findActive();    // "ko je sada ACTIVE"
await prisma.$transaction((tx) => persist(tx, { record, previousActive }));
```

Tri stvari su mogle poći po zlu, sve tri tiho:

1. **Dvije ACTIVE verzije.** Dvije aktivacije različitih kandidata pročitaju isti `previousActive`, pa svaka promoviše svoj red. Redovi se ne preklapaju, PostgreSQL nema razloga da se pobuni, oba commita prođu. `findActive()` je `findFirst` — od tog trenutka aplikacija nasumično bira šta je „aktivna konfiguracija", a rollback računa na pogrešnu prethodnu verziju.
2. **Ista verzija dvaput.** Provjera `candidate.status === 'ACTIVE'` je bila unutar transakcije, ali nad redom pročitanim izvan nje; dva paralelna zahtjeva je prođu oba.
3. **Prethodnik označen bez svog nasljednika.** Kad oba zahtjeva degradiraju isti `previousActive`, pobjednik ostavlja prethodnika označenog kao zamijenjenog aktivacijom koja se nije desila za njega.

Nijedan od ovih scenarija nije ostavljao grešku u logu — samo stanje koje niko nije odobrio.

## 2. Odluka: brava, pa CAS, pa indeks

**a) Brava nad aktivacijom (`lockConfigActivation`).** `pg_advisory_xact_lock(hashtext('config-versioning:activate'))` kao prva naredba transakcije. Zašto advisory, a ne red: prije prve aktivacije ne postoji red koji je sigurno tu, a `pg_advisory_xact_lock` oslobađa sama transakcija — aktivacija koja padne ne ostavlja bravu za sobom.

**b) Stanje se čita pod bravom.** `persistActivatedConfigVersion` sada prima `candidateId`, a ne snimak reda: kandidat, njegov status i **trenutni ACTIVE** čitaju se unutar transakcije poslije brave. Sve što odluka koristi je stvarno stanje, ne ono koje je ekran vidio prije sekund.

**c) CAS na promociji.** Promocija je `updateMany({ where: { id, status } })` nad statusom pročitanim pod bravom; `count !== 1` znači da je neko drugi pomjerio red i baca `CONFIG_STALE` (409), a cijela transakcija — uključujući primijenjeni snapshot — se vraća.

**d) Invarijanta u bazi.** Migracija `20271206100000_w327_single_active_config_version` dodaje partial unique index:

```sql
CREATE UNIQUE INDEX "ConfigVersion_single_active"
    ON "ConfigVersion" ("status") WHERE "status" = 'ACTIVE';
```

To je zadnja linija: važi i za `psql`, i za budući kod koji zaboravi bravu. Prisma ne može deklarisati partial index, pa je u `schema/ops.prisma` samo komentar koji kaže odakle dolazi i zašto se ne smije „popraviti" uklanjanjem.

**e) Migracija popravlja zatečeno stanje.** Ako baza već ima duplikate, zadržava **najnoviji** ACTIVE (`activatedAt DESC NULLS LAST, version DESC`) i ostale degradira u `VALIDATED` — što je i bilo ponašanje koje je stari kod namjeravao prema zamijenjenoj verziji.

**f) Unique-violation nije 500.** Ako do indeksa ipak dođe (neko je zaobišao bravu), `mapActiveVersionConflict` prevodi `P2002`/`23505` na `ConfigVersion_single_active` u isti `CONFIG_STALE` sa `context: { actualStatus: 'ACTIVE', retryable: true }`. Transakcija se vraća; operator dobija uputu, ne stack trace.

## 3. Zašto `CONFIG_STALE`, a ne novi kod

W3.26 je uveo `CONFIG_STALE` za „konfiguracija se pomjerila dok je ekran bio otvoren". Za administratora su to iste dvije rečenice — „neko je promijenio konfiguraciju, osvježi i odluči ponovo" — pa dijele kod, HTTP status (409) i frontend mapiranje (`errors.configStale`; config-versioning ekrani imaju svoj `configVersions.errorStale`). Dva skoro identična koda bi značila dva skoro identična prevoda i dvije prilike da se razlikuju.

## 4. Redoslijed bravi

Aktivacija uzima **advisory** bravu, a zatim, unutar `applySettingsSnapshot`, dodiruje `ConfigRevision` red koji W3.26 koristi kao bravu settings pisaca (revision bump). Redoslijed je svuda isti (advisory → revision), a settings pisci uzimaju samo revision bravu — pa ciklusa nema i deadlock je nemoguć po konstrukciji, ne po sreći.

## 5. Dokaz

| nivo | fajl | šta pokriva |
| --- | --- | --- |
| unit | `raw-query.spec.ts` (2) | `$queryRaw` se poziva **na** klijentu (receiver), `null` za double bez raw SQL-a |
| unit | `lock-config-activation.spec.ts` (3) | jedna `pg_advisory_xact_lock(hashtext(...))` naredba, transakcijski opseg, receiver, no-op za double |
| unit | `map-active-version-conflict.spec.ts` (5) | prepoznaje samo violation na `ConfigVersion_single_active`; prevodi ga u `CONFIG_STALE`; ostale greške ne dira; 409 mapiranje; svaki kod ima poruku |
| integracija | `config-version-activation.integration.spec.ts` (PostgreSQL, **dvije konekcije**) | (1) baza odbija drugi ACTIVE red i red ostaje `VALIDATED`; (2) druga aktivacija se izvršava **poslije** commita prve i vidi je (`second:saw=winner`), a njena promocija pada — nikad dvije ACTIVE; (3) dva **zaključana** pisca nad istim kandidatom: jedan promoviše, drugi dolazi drugi i odbija (`refused`); na kraju jedna ACTIVE verzija |
| frontend | `map-config-version-error` + `config-version-helpers.spec.ts` + `common.json` (bs/en) | `CONFIG_STALE` → `configVersions.errorStale` |
| unit | `persist-activated-config-version.spec.ts` (4) | stvarni `recordConfigVersionChange` (bez mocka): change-log red aktivacije ima **ne-prazan** `before`, demote ide prije promocije, izgubljeni CAS ne piše ni change-log red, već `ACTIVE` kandidat se odbija |

## 6. Šta je CI našao u prvom prolazu

Prvi run integracije pao je na dvije stvari, obje poučne:

1. **`pg_advisory_xact_lock` vraća `void`.** Prisma raw-query deserializer odbija kolonu za koju nema skalar („this column is marked as Unsupported in your Prisma schema"), pa je brava pucala prije nego što je ikoga zaključala. Popravka je `::text` cast (`SELECT pg_advisory_xact_lock(hashtext($1))::text AS "lock"`), a unit test sada traži taj cast — jer bez njega integracija pada tek u CI-ju, a unit testovi ostanu zeleni.
2. **Goli `updateMany where {id, status}` nije pouzdan CAS.** Test koji je zvao `updateMany` na dvije konekcije bez brave dobio je `count = 1` **dvaput**. To je i razlog zašto je brava primarni mehanizam, a CAS sekundarna provjera pod njom — a ne obrnuto. Test je prepisan na oblik koji proizvodnja koristi (brava → čitanje → uslovna promocija) i sada je deterministički: jedan `promoted`, jedan `refused`.

## 7. Migracija i deploy

`20271206100000_w327_single_active_config_version` je **aditivna po šemi**, ali mijenja podatke ako baza ima duplikate (degradira sve osim najnovijeg ACTIVE reda). MORA biti primijenjena prije nego novi kod krene u rad:

- `database-runtime-contract` pinuje upravo ovu migraciju, pa readiness vraća 503 dok se ne primijeni;
- stari kod i novi indeks su kompatibilni u oba smjera (stari kod bi u teoriji mogao pokušati drugi ACTIVE — tada bi dobio grešku umjesto tihog kvara, što je i svrha).

## 8. Šta ostaje otvoreno

Ostaje u istom modulu, po planu: `-03` (validacija se može isključiti), `-05` (apply/rollback semantika i parity), `-06` (scopes ne ograničavaju collect/apply), `-07` (export bez step-upa), `-08` (`nextVersionNumber` je read-max race — **nije** riješen ovim paketom; unique index na `version` hvata duplikat, ali create i dalje može pasti umjesto da dobije sljedeći broj), `-09` (validate/status CAS), `-10` (rollback DRAFT nastaje izvan transakcije), `-11`–`-20`.

Posebno: `-08` i `-10` su isti mehanizam kao ovaj paket, pa bi ih sljedeći paket mogao uzeti zajedno bez novog dizajna.

## 9. Šta je deploy našao (treći defekt)

Prvi prolaz poslije merge-a (`#115`, `master` = `c4d6fee6`) i poslije popravke casta (`#116`, `f2e30226`) pokazao je da je E2E `09-config-ops` **i dalje** crven na živom stacku, sa `activation failed (500)`. `/health` je potvrdio da stack vrti `f2e3022`, dakle problem nije bio u deploy-u. Stack trace iz kontejnera:

```
ChangeLogError: config_version: update has an empty snapshot
code=DIFF_CONTRADICTS_ACTION
  at changelog change-log-invariants (contradiction)
  at createChangeLogCommand
  at recordConfigVersionChange
  at persistActivatedConfigVersion
```

`persistActivatedConfigVersion` je uz promociju pisao change-log red sa `action: 'update'` i `before: {}`. Recorder (W3.19) odbija `update` koji sa jedne strane nema stanje — i ispravno: update opisuje red koji je prije postojao. Zaključak: **svaka aktivacija u stvarnom deploy-u vraća 500** od W3.19, a testovi to nisu vidjeli jer nijedan test ovog modula nije prolazio kroz recorder (unit testovi su stajali prije change-log pisanja, a integracioni spec vozi bravu i CAS direktno).

Popravka: `before` je sada **snapshot koji je kandidat nosio** (`input.snapshot`, tj. ono što je aktivacija tražila), a `after` je **snapshot koji je stvarno upisan** (`appliedSnapshot`, tj. šta je apply faza materijalizovala). Diff change-log reda je time tačno materijalizacija koju je aktivacija izvršila, a `recordConfigVersionChange` više ne prima `{}` (tip: `before: ConfigSnapshot`).

Regresija je pokrivena sa `persist-activated-config-version.spec.ts`, koji **ne mockuje** `recordConfigVersionChange` — invarijanta recorder-a je sama asercija. Pouka za registar: integracioni test mehanizma ne zamjenjuje test putanje koju korisnik stvarno izvršava; ovaj modul je imao bravu pod testom, a `activate` endpoint ne.

## 10. Drugi sloj istog kvara: audit allowlist

Poslije popravke change-log `before`-a, deploy `7ef1389` (koji sadrži `375b611`) i dalje je vraćao 500 na aktivaciji. Uzrok je isti obrazac, jedan korak dalje: `persistActivatedConfigVersion` je u audit metadata dodao `previouslyActiveVersion`, a `audit-action-schema-registry` drži **verzionisanu allowlistu** po akciji — `config_version.activate` i `config_version.rollback` su dozvoljavali samo `reason`, `rollbackOfVersion`, `version`. `prepareAuditEntry` baca običan `Error` (`AUDIT_METADATA_FIELD_NOT_ALLOWED:…`), pa cijela transakcija (snapshot + promocija + change log) padne i endpoint vrati 500.

Popravka ide po konvenciji iz tog registra, ne mimo nje:

- obje akcije dobijaju `previouslyActiveVersion` u allowlistu i **schema version 2** (`audit-action-schema-registry`);
- `audit-action-compatibility-registry` podiže `schemaVersion` na 2 za obje akcije;
- bump je eksplicitno upisan u oba `bumpedSchemaVersions` mape u specovima — silent izmjena verzionisanog ugovora pada test;
- `audit-action-schema-registry.spec.ts` pinuje metadata koju aktivacija/rollback **stvarno** šalju;
- `persist-activated-config-version.spec.ts` više **ne mockuje** ni change-log ni audit recorder: dvije invarijante („update ima `before`" i „metapodaci su u allowlisti") su same asercije.

Pouka je ista kao u §9, samo oštrija: ovaj modul je imao testove za bravu, CAS i indeks, a nijedan test nije prolazio kroz **recordere** koje aktivacija zove. Zato su dva defekta stigla do produkcije, oba u istom pozivu, oba nevidljiva CI-ju koji zeleno pokazuje 6378 testova.

## 11. Treći sloj: rollback je pravio `DRAFT` koji sam ne može aktivirati

Kad su oba 500-a nestala, E2E `09-config-ops` je prošao aktivaciju i pao na **rollback**-u sa `CONFIG_VALIDATION_FAILED`. Uzrok je direktna posljedica ovog paketa: `persistActivatedConfigVersion` sada **pod bravom** ponovo čita kandidata i traži `VALIDATED`/`SHADOW`. `executeConfigRollback` je svoj red pravio kao `DRAFT` (`repository.create` bez statusa → default `DRAFT`), pa ga vlastiti kreator nikad nije mogao aktivirati. Prije W3.27 provjera je gledala zapis pročitan **izvan** transakcije i rollback je prolazio.

Popravka: rollback red se stvara kao `VALIDATED`, i to je tačno njegovo stanje — snapshot je već provjerio `assertConfigActivationAllowed` prije nego red postoji. Ostaje da se `create` premjesti **u** transakciju (to je nalaz `-10`, „rollback DRAFT nastaje izvan transakcije"); status više nije prepreka.

Pokriveno sa `execute-config-rollback.spec.ts` (3 testa): red se kreira sa `status: 'VALIDATED'`, aktivacija dobija `previousStatus: 'ROLLED_BACK'` i `auditAction: 'config_version.rollback'`, verzija koja nije ACTIVE se odbija, rollback koji je isključen se odbija.

Pouka se ponavlja treći put u istom paketu: **promjena ugovora pod bravom mijenja i pozivaoce**. Zato su sada pod testom svi pozivaoci koji ulaze u `persistActivatedConfigVersion` — `activate` (kroz servis), `rollback` (kroz `executeConfigRollback`) i same recordere.
