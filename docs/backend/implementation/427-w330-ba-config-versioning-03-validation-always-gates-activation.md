# W3.30 — `BA-config-versioning-03`: validacija je uvijek kapija, s jednim vratima

**Datum:** 2026-12-06
**Nalaz:** [`BA-config-versioning-03`](../audits/30-config-versioning.md#13-registar-nalaza) (P1, `config-versioning`)
**Veze:** [`W3.29`](426-w329-ba-config-versioning-06-scope-gated-collect-apply.md) (scope-gated validacija), [`W3.28`](425-w328-ba-config-versioning-05-per-domain-apply-parity.md) (parity poslije apply-a)

## 1. Nalaz

Dva prekidača su tiho uklanjala validaciju:

| prekidač | šta je radio | posljedica |
| --- | --- | --- |
| `validationEnabled = false` | `validateConfigSnapshot` se vraćao odmah, sa samo „mandatory" provjerama | `POST /:id/validate` vraća `valid: true` za snapshot koji niko nije pogledao, `DRAFT → VALIDATED`, pa neprovjeren destruktivni apply |
| `blockActivationOnError = false` | aktivacija je ignorisala **nađene** greške | isto, ali bez lažnog `valid: true` — greške su postojale i samo nisu blokirale |

Oba su bila konfiguracija, ne odluka: jedno privatno podešavanje je moglo pretvoriti `routing` replace u neprovjeren brisanje.

## 2. Odluka

**Validacija se uvijek računa.** `validationEnabled` više ne može isključiti kapiju — opisuje samo da li se automatski pre-check izvršava pri create/import.

**Kapija ima tačno jedna vrata — break-glass — i ona traže sva tri uslova istovremeno:**

1. instalacija je svjesno otvorila vrata (`blockActivationOnError = false`);
2. akter je **SUPER_ADMIN** (iz principal konteksta koji je guard lanac već učitao — nema novog upita);
3. zahtjev nosi eksplicitno `acknowledgeValidationErrors: true`.

Bez sva tri: `409 CONFIG_VALIDATION_FAILED` sa greškama i `context.reason` koji tačno kaže gdje je zapelo — `validation-blocked` (vrata zatvorena), `break-glass-required` (vrata otvorena, nedostaje akter ili potvrda), `mandatory-rule-violated`.

**Šta se nikad ne može waive-ovati:** strukturalne invarijante kataloga (`validateCatalogDomainSnapshot` — nevažeći lifecycle status, dvije ACTIVE verzije forme, neispravna šema). Njihova primjena **kvarni** stanje, ne mijenja ga. Routing coverage (`ROUTING_UNCOVERED`) je od sada policy provjera, ne strukturalna: waivable je, ali samo kroz break-glass — prije je bio „mandatory", što bi break-glass učinilo mrtvim kodom za jedinu klasu grešaka zbog koje operateri uopšte traže izlaz.

**Scope i dalje vlada** (`W3.29`): i mandatory provjere se filtriraju po efektivnom scope-u — domen koji se ne primjenjuje ne može blokirati aktivaciju.

## 3. Dokaz u audit tragu

Break-glass aktivacija upisuje `validationBypass: { issueCount, codes }` u audit metadata akcije `config_version.activate` (schema **v3**, allowlista + compatibility registry podignuti zajedno). Samo brojevi i kodovi — nikad poruke, jer one citiraju vrijednosti konfiguracije. Odluka je time pregledna poslije činjenice, a ne „nešto se desilo".

## 4. Šta API sada kaže

- `POST /config-versions/:id/activate` prima opcionalno `acknowledgeValidationErrors: boolean`; bez SUPER_ADMIN-a i otvorenih vrata odgovor je 409, ne tiho prihvatanje.
- `GET /config-versions/:id/apply-plan`: `activationReady` je `false` kad god postoje problemi — i kada su vrata otvorena. Novi `activationRequiresBreakGlass` kaže da postoji put, ali plan nikad ne tvrdi da je verzija čista kad nije.

## 5. Odluka o UI-ju

Break-glass **nema dugme u UI-ju**. To je namjerno: waive sigurnosne provjere je rijedak, ručni čin SUPER_ADMIN-a kroz API, sa audit tragom. Dodavanje dugmeta u svakodnevni ekran učinilo bi izlaz običnom opcijom, a to je tačno ono što je nalaz i kritikovao.

## 6. Dokaz

| nivo | fajl | šta pokriva |
| --- | --- | --- |
| unit | `config-activation-validation-gate.spec.ts` (7) | validacija radi i sa `validationEnabled=false`; kapija odbija; potvrda sama ne otvara vrata; scoped pisac ne može sam sebi; SUPER_ADMIN bez potvrde ne prolazi; pun trio waive-uje i prijavljuje šta je waive-ovano; `validate()` **ne** promoviše DRAFT |
| unit | `config-versioning.validate.spec.ts` (2 izmijenjena) | routing coverage blokira sa `validationEnabled=false` i waivable je samo kroz trio; kataloška invarijanta se ne može waive-ovati ni punim triom |
| unit | `build-config-apply-plan.spec.ts` (+1) | `activationReady=false` i `activationRequiresBreakGlass=true` kad problemi postoje a vrata su otvorena |
| unit | `persist-activated-config-version.spec.ts` (+1) | `validationBypass` završi u audit metadata redu |
| unit | `audit-action-schema-registry.spec.ts` (+1), `audit-action-compatibility-registry.spec.ts` | schema v3 i compatibility v3 za `config_version.activate`; break-glass metadata prolazi allowlistu |

Širi run: `jest src/modules/{config-versioning,audit-log,settings,change-log}` → **98 suita / 508 testova**.

## 7. Šta ostaje otvoreno

- `-07` (export bez step-upa) — sljedeći paket.
- `-08` (`nextVersionNumber` read-max race), `-09` (validate/status CAS), `-10` (rollback `create` van transakcije).
- `-12` (shadow ne zapisuje dokaz) i `-18` (sample nije stratifikovan).
