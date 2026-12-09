# W3.50 — `BA-privacy-07`: mlada sesija nije drugi faktor

**Datum:** 2027-01-14
**Nalaz:** [`BA-privacy-07`](../audits/11-privacy.md#ba-privacy-07--fresh-session-fallback-ne-dokazuje-sso-mfa) (fresh-session fallback ne dokazuje SSO MFA, P2)
**Veze:** [`W3.49`](455-w349-ba-privacy-06-export-download-delivery.md) (isti niz, dokaz o isporuci), [`W2.48`](410-w313-ba-privacy-02-erasure-step-manifest.md) (passkey step-up kao dokaz identiteta), audit `privacy.erasure.requested` / `privacy.erasure.approved` (`identity` metadata)
**Migracija:** **151** — `20280114120000_w350_session_federated_assurance` (aditivna: `UserSession.federatedAssurance`; primjenjuje je korisnik sa `npx prisma migrate deploy`).

## 1. Defekt

`PrivacyIdentityConfirmer.confirm()` ima tri grane: svjež passkey step-up, TOTP/recovery kod, i — za račune bez lokalnog MFA — **bilo koju sesiju korisnika mlađu od 15 minuta**. Treća grana nije provjeravala ništa osim `userId`, `revokedAt` i `createdAt`: ni `provider`, ni način prijave, ni `acr`/`amr` claimove, ni `mfaSatisfied`.

Posljedica je bila tačno ono što potvrda identiteta treba da spriječi:

- **lokalni račun bez MFA** je dobijao prolaz na osnovu same lozinke — mlada sesija je tretirana kao drugi faktor, iako nijedan faktor nije postojao;
- **SSO sesija** je prolazila zato što je „Entra ionako ima MFA“ — pretpostavka o konfiguraciji tenanta, ne dokaz o **ovoj** prijavi. Tenant bez Conditional Access politike, ili prijava koja je zaobišla MFA, prolazila je isto;
- sve što je o sesiji pisalo (audit `identity: 'fresh_session'`) bilo je tvrdnja bez pokrića.

## 2. Rješenje: tvrdnja iz tokena, kolona, pa odluka

**Tvrdnja (`entra-mfa-assurance.ts`).** Nova čista funkcija `readFederatedMfaAssurance(payload)` čita **verificirani** ID-token:

| claim | prihvaćeno kao drugi faktor |
|---|---|
| `amr` (niz ili string) | sadrži `mfa` (ili `multipleauthn`), case-insensitive |
| `acr` (string) | iznosi `mfa`, završava na `:mfa`, ili mu je segment `mfa` (`urn:…:mfa`) |
| bilo šta drugo — nema claima, `null`, broj, nepoznata vrijednost | `none` |

Nepoznato se **nikad** ne tumači u korist korisnika: `Conditional Access` u tenantu nije dokaz da je ova prijava prošla kroz njega.

**Prijenos (`NormalizedEntraIdentity` → `AuthenticatedPrincipal` → sesija).** `normalizeEntraIdTokenClaims` vraća `mfaAssurance`; `EntraAuthenticationProvider` je stavlja na principal kao `federatedMfaAssurance`; `AuthenticationService.issueSession` je prosljeđuje u `SessionRegistryService.create`, koji je upisuje u novu kolonu. **Lokalne prijave ne pišu ništa** — njihov faktor dokazuje se po zahtjevu (`mfaMethod` već nosi način), a ne pri kreiranju sesije.

**Šema (migracija 151).** `UserSession.federatedAssurance VARCHAR(16)` — `'mfa'`, `'none'` ili `NULL`. `NULL` ima tri značenja koja se svode na isto: lokalna sesija, red napisan prije ove kolone, ili sesija bez ijedne tvrdnje. Nijedno od njih nije dokaz.

**Odluka (`privacy-identity-confirmer.ts`).** Redoslijed grana je nepromijenjen (passkey → kod → fallback), ali fallback sada traži **i** mladost **i** dokaz:

| stanje sesije (≤ 15 min) | ishod |
|---|---|
| `provider = 'entra'` i `federatedAssurance = 'mfa'` | `federated_mfa` — prolaz |
| `provider = 'entra'` sa `'none'` ili `NULL` | `IDENTITY_CONFIRMATION_REQUIRED`, `method: 'federated_mfa'` |
| `provider = 'local'`/`'legacy'` i račun **ima** passkey | `IDENTITY_CONFIRMATION_REQUIRED`, `method: 'mfa'` — dijalog nudi passkey step-up |
| `provider = 'local'`/`'legacy'` i račun **nema** nijedan faktor | `IDENTITY_CONFIRMATION_REQUIRED`, `method: 'enrollment_required'` |
| nema sesije / tuđa / opozvana / starija od 15 min | `IDENTITY_CONFIRMATION_REQUIRED`, `method: 'fresh_session'` |

Povratna vrijednost `'fresh_session'` je ugašena; audit `identity` metadata sada nosi `'passkey'`, `'mfa'` ili `'federated_mfa'` — tvrdnja odgovara dokazu. Postojeći redovi u auditnom tragu zadržavaju staro ime, što je i tačno: oni su bili upravo ta labava grana.

**Zašto tri različita `method`, a ne jedan.** Do sada je `method` bio detalj koji je standardni error envelope **odbacivao** (`buildDetails` čita samo `details`), pa je frontend na svaki `IDENTITY_CONFIRMATION_REQUIRED` otvarao dijalog za kod — i za korisnika bez MFA, kojem kod ne može uspjeti. `mapPrivacyError` sada šalje `details: { method }` (uz postojeći top-level `method`, da se ne razbije nijedan čitač), a `useIdentityGuard` otvara dijalog **samo** za `mfa`. Za `enrollment_required` toast kaže da se uključi MFA/registruje passkey, a za `federated_mfa`/`fresh_session` da se prijavi ponovo putem SSO-a uz MFA — jedine dvije radnje koje stvarno mogu uspjeti.

## 3. Dokaz

**Unit — `entra-mfa-assurance.spec.ts` 5:** `amr` niz (uključujući velika slova), `amr` string, `acr` URN, password-only (`none`), i missing/unreadable claim (`none`, uključujući `['mfaa']`, brojeve i `null`).

**Unit — `normalize-entra-id-token-claims.spec.ts` +1** (`amr: ['pwd','mfa']` → `'mfa'`, `amr: ['pwd']` → `'none'`, bez claima → `'none'`) i **`microsoft-entra-id-token.verifier.spec.ts` +1**: potpisani token sa `amr` prolazi kroz pravi verifier i vraća `'mfa'` — tvrdnja se čita iz **verificiranog** payloada, ne iz bilo kojeg JSON-a.

**Unit — `privacy-identity-confirmer.spec.ts` 16** (bilo 4; matrica je sada potpuna): passkey se troši prije ičega; kod (`mfa`), prazan kod, pogrešan kod, `MFA_UNAVAILABLE` → 503; zatim fallback: federated `mfa` prolazi, lokalna mlada sesija → `enrollment_required`, lokalna sa passkey-jem → `mfa` (dijalog zadržava jedini put do step-up-a), nečitljiv broj passkey-a → `mfa` (ne mrtva ulica), `legacy` → `enrollment_required`, `entra` sa `none` → `federated_mfa`, `entra` sa `NULL` → `federated_mfa`, 16 min stara → `fresh_session`, 14 min stara → prolaz, opozvana i tuđa sesija → `fresh_session`, bez sesije → `fresh_session`.

**Unit — `authentication.service.spec.ts` +1:** Entra prijava prosljeđuje `federatedAssurance: 'mfa'` odnosno `'none'` u `SessionRegistryService.create` — ono što je token rekao, ništa više.

**Unit — `entra-authentication.provider.spec.ts`:** principal nosi `federatedMfaAssurance` iz verificirane identitete (i dalje bez `provider` polja i bez tokena u njemu).

**Integracija — `privacy-identity-confirmer.integration.spec.ts` 6** nad pravim PostgreSQL-om (`PRIVACY_IT_DATABASE_URL`): sesija nastala kroz pravi `SessionRegistryService.create` nosi `'mfa'` i prolazi; `'none'` pada; lokalna prijava ostavlja `NULL` i pada (`enrollment_required`); lokalni račun sa stvarnim redom u `UserPasskeyCredential` dobija `mfa`; `entra` red bez kolone (deploy-day stanje) pada; 16 min star i opozvan red padaju. Lažni Prisma ovo ne može dokazati — kolona mora preživjeti round trip.

**Frontend — `privacy-view.spec.ts` +2:** `identityConfirmationMethod` čita `details.method` i vraća `'mfa'` kao default za starije servere i nepoznate vrijednosti; `needsIdentityCode` je `true` samo za `mfa`.

## 4. Deploy i ponašanje

- Migracija **151** je aditivna; `NULL` je siguran default (ništa ne prolazi).
- **Sesije otvorene prije deploya nemaju tvrdnju** i neće proći fallback do sljedeće prijave. To je namjerno: dokaz se ne može retroaktivno izmisliti. Korisnici sa passkey-jem prolaze odmah (step-up), ostali se prijavljuju ponovo — SSO prijava odmah upisuje `'mfa'`/`'none'`.
- Lokalni račun bez MFA i bez passkey-a više **nikad** ne prolazi potvrdu; poruka ga upućuje na uključivanje MFA. To je acceptance kriterij nalaza („zahtijevati faktor za local account“), ne regresija. Račun koji **ima** passkey dobija standardni dijalog (kod + „Potvrdi passkeyjem“), pa postojao faktor ne postaje nedostupan.
- Ako tenant ne izdaje `amr`/`acr` sa MFA, SSO korisnici će uz svaku osjetljivu radnju morati passkey step-up. To je vidljivo i mjerljivo (`method: 'federated_mfa'` u odgovoru), umjesto tihog prolaza.

## 5. Verifikacija

```
node scripts/prisma-offline.mjs generate
npx jest src/modules/privacy src/modules/authentication --maxWorkers=1   # 612 passed, 57 skipped (integracija bez DB)
npx eslint <izmjene>                                                      # čisto
npx nest build                                                            # prolazi
npm run db:migration-policy:check                                         # 151 migracija
node scripts/check-backend-wiring.mjs                                     # 99 / 640
cd frontend && npx tsc -b && npx vitest run && npm run build              # 2006 testova
```

Integracijski spec se lokalno preskače (nema `PRIVACY_IT_DATABASE_URL`); dokaz se dobija u CI integracionom jobu, gdje je baza migrirana stvarnim `prisma migrate deploy`.
