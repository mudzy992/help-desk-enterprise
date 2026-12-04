# W3.64 — `BA-config-versioning-12`: shadow provjera je događaj, ne utisak

**Datum:** 2026-12-07
**Nalaz:** [`BA-config-versioning-12`](../audits/30-config-versioning.md#13-registar-nalaza) (shadow ne zapisuje SHADOW status, actor, rezultat ni acceptance threshold, P2)
**Veze:** [`W3.27`](424-w327-ba-config-versioning-04-single-active-activation.md) (lock/CAS), [`W3.30`](427-w330-ba-config-versioning-03-validation-always-gates-activation.md) (validacija kao kapija), [`W3.32`](429-w332-ba-config-versioning-08-10-identity-and-status-inside-transaction.md) (status je CAS, ne želja)

## 1. Defekt: provjera koja nije ostavila trag

`POST /config-versions/:id/shadow` je radio tačno ono što ime kaže — i ništa više:

```
pročitaj kandidat → pročitaj aktivnu verziju → uporedi zadnjih 200 tiketa → vrati dva brojača
```

Nije pisao **ništa**: ni aktera, ni vrijeme, ni rezultat, a `SHADOW` je ostajao mrtva vrijednost enuma koju je aktivacioni helper već prihvatao (`VALIDATED`/`SHADOW`). „Pogledali smo shadow prije aktivacije" bila je usmena tradicija: operater nije mogao dokazati da je provjera rađena, auditor nije mogao pročitati šta je pokazala, a naredni administrator nije mogao znati da li je brojka koju vidi svježa ili je od prije tri izmjene konfiguracije. Nije postojao ni pojam „prihvatljivo" — bila su dva broja i osjećaj.

## 2. Rješenje

### 2.1 Dokaz živi na redu verzije (migracija `20271207100000_w364_shadow_evidence`)

```
ConfigVersion
  shadowedAt        DateTime?
  shadowedByUserId  String?   (FK → User, ON DELETE SET NULL)
  shadowResult      Json?     (diff + verdikt + prag po kojem je suđen)
```

Na redu, a ne u pomoćnoj tabeli, jer se **snapshot verzije nikad ne mijenja** poslije kreiranja: dokaz vezan za red ne može se odvojiti od sadržaja koji opisuje. `shadowedBy` je `SET NULL` kao i `createdBy` — provjera ostaje, referenca na identitet prati retention pravila identitet tabele. Migracija je aditivna: tri nullable kolone, jedan nullable FK, indeks; nijedan red se ne prepisuje, ništa se ne briše.

### 2.2 Provjera je transakcija, ne proračun

`execute-config-shadow.ts` (izdvojen iz `execute-config-rollback.ts`) sada:

1. odbija ako je shadow mode isključen (`SHADOW_MODE_DISABLED`),
2. odbija verziju čija je odluka već donesena — `ACTIVE`/`ROLLED_BACK` → **409 `CONFIG_SHADOW_NOT_READY`** sa statusom u `context`,
3. računa diff (kandidat vs aktivna verzija, ili živo stanje ako aktivne nema),
4. sudi ga politikom (2.3),
5. upisuje **jednim** `updateMany`: `status`, `shadowedAt`, `shadowedByUserId`, `shadowResult` — uslov je „ako je verzija još u shadowable statusu". `count !== 1` → `CONFIG_STALE` (`W3.32` obrazac: dokaz ne smije sletjeti na red koji je u međuvremenu otišao dalje),
6. u istoj transakciji piše audit `config_version.shadow` (nova akcija, allowlista: `version`, `sampleSize`, `routingGroupMismatches`, `slaRuleMismatches`, `mismatchRatio`, `maxMismatchRatio`, `accepted`, `policyVersion` — brojevi i omjeri, nikad ID-jevi tiketa ni sadržaj).

Status se mijenja **samo** iz `VALIDATED` u `SHADOW`. `DRAFT` ostaje `DRAFT`: shadow nije validacija, i promocija nacrta bi pustila provjeru da preskoči kapiju koju `validate` predstavlja. Ponovljena provjera ostaje `SHADOW`.

### 2.3 Prihvatanje je aritmetika, ne utisak

`shadow-acceptance-policy.ts`, verzija politike **1**:

- omjer se računa po **tiketima**, ne po brojačima: tiket kojem se promijeni i grupa i SLA je jedan tiket čije se postupanje promijenilo (zato `computeShadowDiff` sada vraća i `ticketsWithMismatch`),
- `mismatchRatio = ticketsWithMismatch / sampleSize`, zaokružen na 4 decimale da ekran ne prikazuje `0.30000000000000004`,
- prag je **uključiv** (`<=`), pa vrijednost na granici prolazi,
- **prazan uzorak nije prihvatanje**: „nismo uzorkovali ništa" i „ništa se ne bi promijenilo" su različite tvrdnje → `accepted: false`, `reason: 'no-sample'`,
- `policyVersion` i `maxMismatchRatio` idu **u dokaz**, pa provjera suđena starijim, blažim pragom ne može biti pročitana kao današnja.

### 2.4 Prag može blokirati aktivaciju — i to je odluka, ne iznenađenje

Dva nova privatna settings ključa (default `shadowMode.enabled = true`, pa bi bez ovoga svaka instalacija stala):

| ključ | tip | default | značenje |
| --- | --- | --- | --- |
| `private.configVersioning.shadowMode.requireAcceptedRun` | boolean | **false** | aktivacija traži prihvaćenu provjeru |
| `private.configVersioning.shadowMode.maxMismatchRatio` | number 0–1 | **0.1** | udio uzorka koji smije promijeniti rezultat |

`assert-shadow-evidence-accepted.ts` se poziva **unutar** aktivacione transakcije, pod activation lockom, odmah poslije čitanja kandidata (`persistActivatedConfigVersion`, `requireAcceptedShadow: true` iz `activate`-a):

- nema dokaza → **409 `CONFIG_SHADOW_THRESHOLD_NOT_MET`**, `context.reason = 'no-run'`,
- dokaz postoji ali nije prihvaćen → isti kod, `context.reason = 'mismatch-ratio'` + `sampleSize`, `ticketsWithMismatch`, `mismatchRatio`, `maxMismatchRatio`, `runAt`,
- neispravan JSON u koloni se čita kao „nema upotrebljivog dokaza", ne kao 500.

**Rollback ne traži dokaz.** Rollback je put kojim se ide kad je aktivirano stanje problem; tražiti shadow provjeru za verziju koja vraća staro stanje bilo bi stavljanje procedure pred izlaz u nuždi. Zato je kapija parametar koji poziva `activate`, a ne svojstvo `persist`-a. Isto važi za `createCandidate` put (rollback red nastaje unutar transakcije).

### 2.5 Ekran čita ono što baza zna

`GET /config-versions` i `GET /config-versions/:id` sada nose `shadow` (ili `null`): `runAt`, `actorUserId`, brojevi, `mismatchRatio`, `maxMismatchRatio`, `policyVersion`, `accepted`, `reason`. Panel je do sada prikazivao samo provjeru koju je **ovaj tab** izračunao — reload ju je brisao, a poslije aktivacije panel je nestajao tačno kad auditor pita šta je provjera rekla. Sada prikazuje zabilježenu provjeru i kad dugme više nije dostupno, sa prihvaćeno/nije prihvaćeno i pragom (`bs`/`en`).

## 3. Dokaz

| nivo | fajl | šta pokriva |
| --- | --- | --- |
| unit | `shadow-acceptance-policy.spec.ts` (6) | prihvatanje unutar praga, odbijanje iznad sa omjerom, granica je inkluzivna, prazan uzorak nije prihvatanje, zaokruživanje, `actorUserId: null` |
| unit | `assert-shadow-evidence-accepted.spec.ts` (5) | ne dira ništa kad kapija nije uključena (ni kad je shadow mode isključen); `no-run`; `mismatch-ratio` sa brojevima; prihvaćeno prolazi; neispravan JSON = nema dokaza |
| unit | `record-shadow-evidence.spec.ts` (5) | `VALIDATED → SHADOW` + dokaz u **istoj** naredbi; `DRAFT` ostaje `DRAFT`; audit sa tačno allowlistanim poljima; `count 0` → `CONFIG_STALE` bez audit reda; `ACTIVE`/`ROLLED_BACK` → `CONFIG_SHADOW_NOT_READY` |
| unit | `execute-config-shadow.spec.ts` (6) | dokaz + akter + prag na redu i u auditu; odbijanje `ACTIVE`; odbijanje kad je shadow mode isključen (nijedan tiket se ne čita); prag iz konfiguracije, ne konstanta; `stale` umjesto lažnog „uspjeha"; fallback na živo stanje kad nema aktivne verzije |
| unit | `persist-activated-config-version.spec.ts` (+4) | bez dokaza → 409 prije ijednog upisa; iznad praga → 409; prihvaćen dokaz → promocija; traženje kapije bez politike je greška programera |
| unit | `parse-config-versioning-configuration.spec.ts` (8) | flag i prag se prenose; granice 0 i 1; negativno / >1 / string / NaN / Infinity / nedostajući flag → `CONFIG_VERSIONING_DISABLED` |
| unit | `to-config-version-response.spec.ts` (5) | `null` kad provjere nema; zabilježena provjera u listi i detalju; fallback aktera na kolonu; neispravan JSON ne ruši listu |
| unit | `compute-shadow-diff.spec.ts` (+1) | tiket sa promijenjenom i grupom i SLA se broji **jednom** |
| integracija | `shadow-evidence.integration.spec.ts` (2) | stvarna PostgreSQL transakcija: `VALIDATED → SHADOW`, dokaz na redu, audit u lančanom logu; `ACTIVE` verzija ne prima dokaz i nema audit reda |
| frontend | `config-version-shadow-panel.spec.tsx` (4) | zabilježena provjera vidljiva bez svježe (i poslije aktivacije), „iznad praga", dugme dok je dostupno, tišina kad nema ni dokaza ni načina |

Uz to: dvije nove settings stavke imaju `bs`/`en` naslov i help (`settings.registry.keys`/`help`, katalog podignut sa 523 na 525 ključa), a nova audit akcija ima prevod (`admin.ops.auditLog.labels.actions.config_version_shadow`) i ulazi u frontend katalog akcija — bez toga bi audit ekran prikazao sirovi kod.

Širi run: `jest {config-versioning,settings,audit-log,change-log,cli}` → **115 suita / 626 testova** prolazi (13 suita / 37 testova skip — DB-gated). `tsc -p tsconfig.build.json`, `eslint`, `npm run build`, `wiring:check` (99/640, 620 auth / 19 public), `check:prisma-generated` (4/4), `db:migration-policy:check` (140 migracija) — čisto. Frontend: `tsc`, `vitest` (`components/config-versions`, `lib/config-versions`, `i18n`) — čisto.

**Migracija:** `20271207100000_w364_shadow_evidence` (aditivna, bez odobrenja za destruktivni SQL). Schema sentinel `expectedSchemaMigration` je podignut na nju.

**Bez regresije ugovora:** W3.27 (lock/CAS), W3.28 (parity), W3.29 (scope), W3.30 (validacijska kapija), W3.31 (step-up izvoz), W3.32 (identitet/status u transakciji) i W3.33 (prisustvo redova) ostaju netaknuti. E2E `09-config-ops` već radi `validate → shadow → activate`, a `canActivateConfigVersion` od ranije prihvata `SHADOW`; pošto je enforcement default **isključen**, postojeće instalacije ne mijenjaju ponašanje dok kapiju ne uključe.

## 4. Šta ostaje otvoreno

- `-13`/`-14` (ključevi/rotacija i granularni budžeti paketa), `-15`–`-17` (paginacija/veličina, retention, cache koherencija), `-18`–`-20` (sample/politika testova). `-19` (potpuna audit politika za shadow) je ovim djelimično pokriven — sama provjera se sada audituje, ali create/validate/list/get/diff još nisu.
- `-18` (stratifikovan uzorak) ostaje: provjera i dalje gleda zadnjih 200 tiketa, bez OU/service/priority stratifikacije i bez coverage metrike. Sada barem postoji zapisan broj uzorka uz svaki verdikt, pa je razlika između „200 tiketa, 4 bi se promijenila" i „0 tiketa, ništa se ne bi promijenilo" vidljiva u dokazu.
- Kapija je namjerno binarna: prihvaćeno ili ne. Ako se u praksi pokaže da su potrebni pragovi po domenu (routing vs SLA), to je nova politika (`policyVersion 2`) i stari dokazi ostaju čitljivi sa svojom verzijom.
