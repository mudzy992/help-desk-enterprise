# W2.48 — `BA-security-04`: namjena step-up markera je vlasništvo servera

**Datum:** 2026-12-08 · **Nalaz:** `BA-security-04` (P2, `security`) · **Status:** zatvoreno · **Veličina:** M

## 1. Nalaz

Oba identity DTO-a (`PasskeyStepUpStartDto`, `PasskeyStepUpVerifyDto`) primala su `purpose` kao
proizvoljan trimovan string do 64 znaka. Servis je pod tim stringom ostavljao challenge
(`webauthn:step:<session>:<purpose>`) i, poslije uspješne asertacije, marker
(`webauthn:step-ok:<session>:<purpose>`). Marker je bio vezan za sesiju i namjenu, ali **namjenu je
birao klijent**.

Posljedice:

1. **Capability prije autorizacije.** Privilegovane namjene (`bulk-password-reset`,
   `rate-limits-change`) troše `SUPER_ADMIN` rute, ali marker se mogao mintovati bez ikakve provjere
   role. Consumer guard je sprječavao trenutni bypass — dok je `SUPER_ADMIN` rola bila prisutna na
   endpointu — ali marker je ostajao u Redis-u do 2 minute i važio je onog trenutka kad akter dobije
   rolu (npr. dodjela role u drugom tabu), bez nove potvrde identiteta.
2. **Neograničen namespace.** Svaki novi consumer dobijao je de facto “javni” ključ: klijent je mogao
   unaprijed mintovati marker za namjenu koja u tom trenutku još ne postoji u kodu, a pojavit će se u
   sljedećem izdanju.
3. **Nekontrolisan ključ.** Vrijednost je ulazila u Redis ključ bez provjere registra (format je
   provjeravan samo na potrošnji, regexom `^[a-z0-9][a-z0-9-]{2,63}$`).

## 2. Korekcija

**Zatvoreni registar namjena** — `backend/src/modules/security/step-up-purposes.ts`:

| Namjena | Traži role | Consumer |
| --- | --- | --- |
| `identity-confirmation` | — (svaki prijavljeni subjekt) | privacy self-service, dijalog potvrde identiteta |
| `bulk-password-reset` | `SUPER_ADMIN` | `POST /security/bulk-password-reset` (W2.23) |
| `rate-limits-change` | `SUPER_ADMIN` | `PUT /security/rate-limits` |

- `stepUpPurposePolicy` veže svaku namjenu na **role koje traži akcija koja je troši**, pa se
  capability izdaje tek nakon autorizacije.
- `StepUpPurposeService.resolveForSubject(subjectId, requested)` je jedina ulazna tačka:
  nepoznata namjena → **`400 STEP_UP_PURPOSE_UNKNOWN`** (prije ijednog Redis upisa), poznata ali
  nedozvoljena rola (ili neaktivan/nepostojeći subjekt) → **`403 STEP_UP_PURPOSE_FORBIDDEN`**.
  Generička `identity-confirmation` ne traži lookup korisnika.
- `IdentityPasskeyService.start/verify` odbijaju neregistrovanu namjenu (`IDENTITY_CONFIRMATION_FAILED`)
  i prije `generateAuthenticationOptions`/`verifyAssertion`; `consumeFreshConfirmation` za
  neregistrovanu namjenu vraća `false` umjesto da čita ključ koji ne postoji.
- `StepUpPolicyService.assertConfirmed` prima `StepUpPurpose` (tip **i** runtime provjera kroz
  `isStepUpPurpose`), pa consumer ne može prihvatiti namjenu koje nema u registru.
- Konstante potrošača (`bulkPasswordResetStepUpPurpose`, `rateLimitsStepUpPurpose`) i privacy
  confirmer više ne pišu literale: čitaju registar. Frontend ima iste stringove u
  `identityStepUpPurpose`; `step-up-purposes.spec.ts` čita `frontend/src/services/security-api.ts` i
  poredi skupove, pa preimenovanje na jednoj strani obara test, a ne klik-put.

Nema migracije i nema promjene Redis formata: ključevi ostaju
`webauthn:step:<session>:<purpose>` / `webauthn:step-ok:<session>:<purpose>`, samo što `<purpose>`
sada dolazi iz registra.

## 3. Dokazi

| Provjera | Rezultat |
| --- | --- |
| `step-up-purposes.spec.ts` | **4** — registar je zatvoren (`../../admin`, prazan string i varijanta sa razmakom nisu namjene), matrica rola, politika za svaku namjenu, drift ugovor sa `frontend/src/services/security-api.ts` |
| `step-up-purpose.service.spec.ts` | **5** — dozvoljene namjene po roli, default bez lookupa, nepoznata namjena odbijena prije čitanja korisnika, privilegovana namjena bez role odbijena, nepostojeći/neaktivan subjekt odbijen |
| `security-identity.controller.spec.ts` | **5** — uspjeh za dozvoljenu namjenu, default, `400` za nepoznatu (ceremonija se ne pokreće), `403` za privilegovanu bez role, `401` bez sesije |
| `identity-passkey.service.spec.ts` | +1 — neregistrovan purpose ne piše challenge i ne troši marker |
| `step-up-policy.service.spec.ts` | +1 — consumer prihvata samo registrovanu namjenu |
| `security` modul | **13 suite / 104 testa** prolazi (2 integracione preskočene) |
| `privacy`, `authentication`, `app.module`, `worker.module` | **72 suite / 528 testova** prolazi |

## 4. Granica

- Marker i dalje nije vezan za credential/authorization epoch — to je `BA-security-05` (`W2.49`).
- `step-up-policy.integration.spec.ts` (Postgres/Redis, CI) prolazi nepromijenjen: format ključa i
  semantika potrošnje su isti.
- Frontend nije mijenjan: šalje tačno tri registrovane vrijednosti; nove greške (`400`/`403`) su za
  klijente koji bi poslali nešto izvan ugovora.
