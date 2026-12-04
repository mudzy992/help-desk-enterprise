# W3.33 — `BA-config-versioning-11`: red koji snapshot nosi se primijeni ili aktivacija puca — nikad tiho ne nestane

**Datum:** 2026-12-06
**Nalaz:** [`BA-config-versioning-11`](../audits/30-config-versioning.md#13-registar-nalaza) (catalog/forms/templates missing red se tiho preskače, P2)
**Veze:** [`W3.28`](425-w328-ba-config-versioning-05-per-domain-apply-parity.md) (per-domain apply ugovor + post-apply parity), [`W3.29`](426-w329-ba-config-versioning-06-scope-gated-collect-apply.md) (scope-gated apply), [`W3.27`](424-w327-ba-config-versioning-04-single-active-activation.md)/[`W3.32`](429-w332-ba-config-versioning-08-10-identity-and-status-inside-transaction.md) (transakcija i promocija)

## 1. Defekt: tri sloja istog tišine

Nalaz je pisan kao „missing red se tiho preskače", ali istraživanje je pokazalo da je tišina bila **tročlana** — svaki sloj sam po sebi dovoljan da nedostatak ostane nevidljiv:

| # | sloj | kod prije | posljedica |
| --- | --- | --- | --- |
| 1 | faza preskače red koji nema živi cilj | `if (current === undefined) continue;` (`apply-templates-snapshot.ts`) | red se ne upiše i ne prijavi |
| 2 | faza **vrati željeni red kao „primijenjeni"** | `appliedTemplates.get(row.id) ?? row` | `applied` snapshot izgleda kompletno iako pola nije upisano |
| 3 | parity poredi `applied` vs **live** | `verifyAppliedConfigSnapshot` (W3.28) | obje strane nemaju red → parity se **slaže** |

Rezultat: operater vidi „aktivirano", audit vidi „aktivirano", a verzija drži manje konfiguracije nego što tvrdi. Nijedan od tri sloja nije greška u sebi — greška je bila pretpostavka da će drugi sloj primijetiti.

Catalog i forms su bili pošteđeni sloja 2 (`applyCatalogSnapshot` gradi `applied` iz stvarno pročitanih redova i vraća `SERVICE_NOT_FOUND`/`FORM_VERSION_NOT_FOUND` sa putanjom), ali su dijelili sloj 3: da je bilo koja catalog faza vratila manje redova nego što snapshot nosi, parity to ne bi vidio. Zato popravka nije „dodaj `else` u templates", nego **jedno pitanje na kraju apply-a, za sve domene**.

## 2. Rješenje

### 2.1 `find-unapplied-snapshot-rows.ts` — pitanje koje parity ne može postaviti

```
findUnappliedSnapshotRows(desired, applied, domains) → readonly { domain, path, code }[]
```

- poredi **prisustvo**, ne vrijednosti (vrijednosti su parity, W3.28): za svaki red iz `desired` mora postojati red istog identiteta u `applied`;
- identitet: `id` za routing.rules, sla.calendars/profiles/rules/escalations, catalog.services, forms.versions, templates.responseTemplates/playbooks; `IMPACT:URGENCY` za `sla.priorityMatrix` (prirodni ključ koji upsert koristi, jer matrica nema stabilan `id` među okruženjima);
- kod je `ROW_NOT_APPLIED_<DOMAIN>`, putanja je ista adresa koju koristi svaki drugi `details[].path` (`templates.playbooks.<id>`, `catalog.services.<id>`), pa UI i CLI ne uče novi format;
- poštuje scope kroz `isConfigApplyDomainInScope` — domen koji ova aktivacija ne posjeduje se ne pita (W3.29);
- header-only `templates` sekcija (`undefined`) nije „nedostatak" — nema šta da se primijeni.

### 2.2 Gdje se pita: u transakciji, prije promocije

`apply-config-snapshot.ts`, poslije svih faza a **prije** `verifyAppliedConfigSnapshot`:

```
apply settings → routing → sla → catalog → templates
  ↓
findUnappliedSnapshotRows(snapshot, applied, domains)   ← novo
  ↓ (bilo koji red) 409 CONFIG_APPLY_INCOMPLETE + details[].path
  ↓ (prazno)
verifyAppliedConfigSnapshot(...)                        ← parity, W3.28
```

Greška nosi `context.rows` (ukupan broj) i do 50 `details` stavki, da odgovor ne naraste na megabajt za snapshot sa hiljadama redova. Budući da je bacanje **unutar** aktivacione transakcije (`persistActivatedConfigVersion`), rollback je automatski: nema demote-a prethodne verzije, nema CAS promocije, nema change-log reda, nema audit reda. `mapConfigVersioningError` prevodi kod u **409** (uz `CONFIG_APPLY_PARITY_MISMATCH`, isti razred odgovora: „ništa nije promijenjeno, pogledaj ponovo").

### 2.3 Templates: preskakanje i eho su uklonjeni, ne samo pokriveni

- **pre-flight odbijanje**: prije ijednog upisa faza prikupi sve `responseTemplates`/`playbooks` koje nemaju živi zajednički cilj (`ownerUserId: null` za šablone) i baca `CONFIG_APPLY_INCOMPLETE` sa svakom putanjom — umjesto `continue`;
- **nema eha**: `applied` se sada gradi isključivo iz mapa onoga što je transakcija **stvarno upisala**; stari `?? row` fallback je izvor sloja 2 i više ga nema;
- **defenzivno**: ista provjera u petlji ostaje kao hard stop, da buduća izmjena ne može vratiti `continue`;
- validatori (`validatePlaybookDefinitions`, `validateReferences`) više ne preskaču red bez cilja nego prijave `ROW_NOT_APPLIED_TEMPLATES` — dosad je to pokrivao filter `applicable*`, pa je grana bila mrtva; sada je eksplicitna.

**Promjena ugovora, namjerna:** snapshot koji nosi šablon bez zajedničkog živog reda (npr. lični šablon drugog korisnika, ili red iz drugog okruženja) se **odbija**, a ne „preskoči". Živi lični šabloni se i dalje nikad ne diraju — samo više ne mogu biti u snapshotu koji se aktivira. `collect-config-snapshot` i dalje čita isključivo zajedničke šablone (`ownerUserId: null`), pa ovo pogađa samo importovane/ručno sastavljene snapshotove — tačno one kod kojih je tišina bila najskuplja.

## 3. Dokaz

| nivo | fajl | šta pokriva |
| --- | --- | --- |
| unit | `find-unapplied-snapshot-rows.spec.ts` (6) | sve prisutno → prazno; missing service/form → `catalog.services.<id>`/`forms.versions.<id>`; missing template/playbook; routing/sla uključujući `IMPACT:URGENCY` ključ; scope filter (samo `settings` → ništa, `templates` → 3 reda); header-only `templates` nije nedostatak |
| unit | `apply-templates-snapshot.spec.ts` (+2, 1 izmijenjen) | red bez živog cilja (lični + nepostojeći šablon + nepostojeći playbook) → `CONFIG_APPLY_INCOMPLETE` sa sve tri putanje, nijedan upis, nijedan audit red; `applied` sadrži **samo** upisane redove (nema eha) |
| unit | `apply-config-snapshot-scopes.spec.ts` (+1) | faza vrati manje nego što snapshot nosi → `CONFIG_APPLY_INCOMPLETE`, a `verifyAppliedConfigSnapshot` se **ne poziva** |
| unit | `map-active-version-conflict.spec.ts` (+1) | kod → **409**, `details[].path` prolazi do klijenta |
| unit | `persist-activated-config-version.spec.ts` (+1) | apply baci `CONFIG_APPLY_INCOMPLETE` → nema `updateMany`/`update`, nema change-log reda, nema audit reda (transakcija se rollback-uje prije promocije) |
| frontend | `config-version-helpers.spec.ts` (+1) | `CONFIG_APPLY_INCOMPLETE` → poruka „nije aktivirano" (`errorParity`), ista instrukcija kao parity — bez novog i18n ključa |
| integracija | `apply-templates-snapshot.integration.spec.ts` (+1) | stvarna PostgreSQL transakcija: snapshot sa nepostojećim šablonom → `CONFIG_APPLY_INCOMPLETE`, šablon i playbook nepromijenjeni, nula change-log redova |

Širi run: `jest {config-versioning,settings,audit-log,change-log,templates,cli}` → **122 suita / 737 testova** prolazi (17 suita / 46 testova skip — DB-gated). `tsc -p tsconfig.build.json`, `eslint src/modules/config-versioning`, `npm run build`, `wiring:check` (99/640, 620 auth / 19 public) i `check:prisma-generated` (4/4) — čisto. Frontend: `vitest` na `lib/config-versions` i `eslint` — čisto.

**Bez migracije:** nema nove kolone, indeksa ni backfilla. W3.27 (lock/CAS), W3.28 (parity), W3.29 (scope), W3.30 (validacija kao kapija), W3.31 (step-up izvoz) i W3.32 (identitet i status u transakciji) ostaju netaknuti; parity i dalje radi tačno ono što mu je ugovor — poredi vrijednosti primijenjenog sa živim stanjem — sada sa `applied` koji ne laže o svom sadržaju.

## 4. Šta ostaje otvoreno

- `-12` (shadow bez zapisanog dokaza), `-13`/`-14` (ključevi/rotacija i granularni budžeti paketa), `-15`–`-17` (paginacija/veličina, retention, cache koherencija), `-18`–`-20` (sample/politika testova).
- Novi checker ne pita o `settings` domenu: ključ koji registry ne poznaje se po ugovoru (W3.28, tabela `config-apply-contract`) ignoriše, i to ostaje dokumentovano ponašanje — „nepoznat ključ" nije red koji snapshot nosi u smislu ovog nalaza.
- Ako apply ikad bude pisao redove koje snapshot **ne** nosi, to je i dalje parityjev posao (`exact`/`set` parity ga hvata); ovaj checker je jednostran po namjeri.
