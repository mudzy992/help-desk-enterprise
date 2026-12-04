# W3.31 — `BA-config-versioning-07`: izvoz paketa traži svjež dokaz identiteta

**Datum:** 2026-12-06
**Nalaz:** [`BA-config-versioning-07`](../audits/30-config-versioning.md#13-registar-nalaza) (P1, `config-versioning`)
**Veze:** [`W3.30`](427-w330-ba-config-versioning-03-validation-always-gates-activation.md), [`W3.29`](426-w329-ba-config-versioning-06-scope-gated-collect-apply.md)

## 1. Nalaz

`GET /config-versions/:id/export` je bio običan `settings.write` GET. Paket nosi **svaku ne-tajnu privatnu postavku** instalacije, a na zahtjev i environment-bound vrijednosti (SMTP hostovi, autentifikacijski endpointi, URL-ovi integracija) — tačno one vrijednosti koje ne smiju napustiti produkcijski stack. Ko je mogao uređivati postavke, mogao je i odnijeti kopiju žive konfiguracije: bez svježeg dokaza identiteta, bez ijednog reda u reviziji koji kaže **kako** se predstavio.

## 2. Odluka

Dvije stvari sada stoje ispred izvoza:

1. **Svjež dokaz identiteta** za vlastitu namjenu `config-export` — isti fail-closed mehanizam koji koriste ostale privilegovane operacije: trenutni TOTP kod ili jednokratni passkey marker vezan za sesiju i namjeru. Bez njega: `401 IDENTITY_CONFIRMATION_REQUIRED` (ili `IDENTITY_CONFIRMATION_FAILED`), isti ugovor koji klijentski dijalog već razumije.
2. **`includeEnvironmentBound=true` traži lokalnog SUPER_ADMIN-a** (`requireLocalSuperAdmin`), pa scoped administrator ne može ni sebi ni drugima otvoriti varijantu s environment-bound vrijednostima. Environment-neutralan paket ostaje dostupan svakome s `settings.write` — ali tek nakon što dokaže ko je.

Namjena je dodana u **zatvoreni registar** `step-up-purposes.ts` sa vlastitim opisom; `step-up-purposes.spec.ts` pinuje listu i ugovor s frontendom (čita `frontend/src/services/security-api.ts`), pa preimenovanje na jednoj strani pada test, a ne klik-put.

## 3. Dokaz u reviziji

`config_version.export` je dobio polje `stepUp` (`passkey` / `totp` / `recovery` / `cli`) — audit schema **v2**, compatibility registry podignut zajedno. Upit „ko je uzeo kopiju i kako je dokazao da je on" sada ima odgovor u jednom redu, bez oslanjanja na access log.

`cli` je svjesna iznimka: `scripts`/`cli` konzola (`npm run config:package`) već ima `DATABASE_URL`, tj. direktan pristup snapshotu, pa bi TOTP tamo bio teatar. Umjesto lažnog dokaza, zapis glasi `stepUp: 'cli'` i izvoz je pripisan operateru koji je komandu pokrenuo.

## 4. Kako kod putuje

Kod putuje **headerom** `X-Step-Up-Code`, ne query parametrom: query string završi u access logovima i historiji browsera. Passkey grana ne šalje kod — server troši marker koji je sam izdao za tu sesiju i tu namjenu.

UI: dugme „Izvezi paket" otvara `IdentityConfirmDialog` s namjerom `config-export`; dijalog nudi trenutni kod i (ako račun ima passkey) „Potvrdi passkeyjem". Dijalog je isti onaj koji koriste rate-limits i privacy operacije — nema novog sigurnosnog obrasca.

## 5. Dokaz

| nivo | fajl | šta pokriva |
| --- | --- | --- |
| backend unit | `package/config-package-export-step-up.spec.ts` (5) | traži step-up s vlastitom namjenom prije ijednog čitanja; `includeEnvironmentBound` ⇒ `requireLocalSuperAdmin: true`; metoda završi u audit metadata; odbijen dokaz ne izvozi ništa i ne piše reviziju; akter bez subjekta ⇒ 401 bez konsultovanja politike |
| backend unit | `step-up-purposes.spec.ts` (+2 assertion-a) | `config-export` je u zatvorenom registru; frontend ugovor ostaje tačan |
| backend unit | `audit-action-schema-registry.spec.ts`, `audit-action-compatibility-registry.spec.ts` | export schema v2 / compatibility v2 |
| frontend unit | `config-package-export.spec.tsx` (4) | dijalog se otvara **prije** ijednog zahtjeva, s namjerom `config-export`; kod ide uz zahtjev; passkey grana šalje `undefined` i poštuje environment-bound prekidač; pogrešan kod ostaje u dijalogu, svaki drugi refuz ide na pozivaočev error surface |

Širi run: `jest {config-versioning,security,audit-log,settings,change-log}` → **118 suita / 734 testa**; frontend `vitest {components/config-versions,lib/config-versions,services}` → **33 fajla / 135 testova**; `build`, `eslint`, `wiring:check` (99/640), `check-api-error-i18n`, `check-client-neutral`, docs provjera — čisto.

## 6. Šta ostaje otvoreno

- Uvoz paketa (`applyEnvironmentBound`, `confirmUnsigned`) još ne traži step-up —rizik je manji jer uvoz kreira `DRAFT` koji se ne aktivira sam, ali je isti obrazac; kandidat za paket uz `-13`/`-14` (ključevi, rotacija, allowlista izvora).
- `-08` (`nextVersionNumber` read-max race), `-09` (validate/status CAS), `-10` (rollback `create` van transakcije), `-11` (tihi skip missing reda), `-12` (shadow bez dokaza).
