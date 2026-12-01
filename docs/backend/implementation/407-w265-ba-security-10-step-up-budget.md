# W2.65 — `BA-security-10`: step-up start/verify ima svoj budžet

**Datum:** 2026-12-03
**Nalaz:** [`BA-security-10`](../audits/09-security.md#ba-security-10--step-up-start-nema-zaseban-abuse-limit) (P3, `security`)
**Veze:** [`W2.48`](../../backend/audits/09-security.md) (`BA-security-04`, purpose registry na istim rutama), `W2.49` (`BA-security-05`, marker), `W2.53` (`BA-security-09`, marker namespace)

## 1. Nalaz

Audit: *identity start/verify kontroler nema route throttling; autentificirani caller može često prepisivati challenge i pokretati DB/RP rad. Acceptance: burst prelazi u 429 bez uticaja na druge sesije, normalna WebAuthn ceremonija ostaje funkcionalna.*

Dvije posljedice, obje stvarne:

1. `POST /security/identity/passkey/start` **prepisuje** challenge te sesije i purposea. Dva zahtjeva iz iste sesije ubijaju ceremoniju koja je u toku — isti efekat kao „buggy UI", bez ijednog napadača.
2. `start` čita kredencijale iz baze i generiše opcije, a `verify` verificira asertaciju; oba su skupi po pozivu i bila su ograničena samo session autentikacijom.

## 2. Korekcija

`step-up-ceremony-budget.ts`, granica po **sesiji i purposeu** (jedinica kojoj ceremonija pripada):

| Vrsta | Dozvola | Prozor |
| --- | --- | --- |
| `start` | 6 | 60 s |
| `verify` | 4 | 60 s |

- Brojanje koristi store koji ceremonija već ima (`PasskeyChallengeStore.setIfAbsent` = Redis `SET NX EX`): svaka dozvola je **slot** koji istječe sa prozorom, pa nema brojača koji treba resetovati, a dvije API instance koje dijele Redis dijele i budžet. Dva paralelna zahtjeva za posljednji slot: tačno jedan prolazi.
- Budžet se troši **prije** ijednog rada: prije `findMany` kredencijala, prije pisanja challengea i prije `verifyAssertion`. Dokaz: spec tvrdi da se broj pisanja u store i broj `verifyAssertion` poziva ne mijenja kad burst pređe granicu.
- Prekoračenje je `PasskeyIdentityError('STEP_UP_RATE_LIMITED')`, a kontroler ga mapira u **429** sa `{ code: 'STEP_UP_RATE_LIMITED' }`. Ne 401: 401 bi rekao „sesija je nestala" i poslao korisnika na ponovnu prijavu umjesto da sačeka prozor. U `verify` se provjera namjerno izvodi **izvan** `catch`-a koji sve pretvara u `IDENTITY_CONFIRMATION_FAILED`.
- Metrika: novi event `step-up-throttled` u `LoginSecurityMetricEvent` (best-effort, nikad ne odlučuje zahtjev) i nova pločica u admin kartici sigurnosnih metrika — jedini broj koji razlikuje napad od korisnika koji se bori sa autentikatorom.
- Frontend: `mapApiError` sada mapira `429` na `errors.rateLimited` (prije je 429 padao na `errors.network`, tj. „provjeri vezu" dok server traži da sačekaš), sa `en`/`bs` tekstom.

## 3. Dokaz

| Provjera | Rezultat |
| --- | --- |
| `step-up-ceremony-budget.spec.ts` (nov) | **7** — tačno `startsPerWindow` startova pa odbijanje; `verify` ima odvojen budžet; druga sesija i drugi purpose ne plaćaju tuđi budžet; prozor vraća dozvolu; dva paralelna zahtjeva za zadnji slot → tačno jedan prolazi; ime slota; 429 status |
| `identity-passkey.service.spec.ts` | +2 — start burst staje prije čitanja kredencijala i prije pisanja challengea; verify burst staje prije `verifyAssertion` i druga sesija ostaje funkcionalna (ukupno **14**) |
| `security-identity.controller.spec.ts` | +1 — `STEP_UP_RATE_LIMITED` → **429** sa kodom, na obje rute (ukupno **6**) |
| `login-security-metrics.service.spec.ts` | exhaustive lista eventova ažurirana (`step-up-throttled`), **5** |
| `jest security\|authentication` | **528** prolazi (24 preskočeno) |
| frontend | `admin-security-metrics-card.spec.tsx` **10**, `map-api-error.spec.ts` **5** (+1 za 429), `i18n:check` zeleno (4760 ključa u oba jezika) |

## 4. Granica

- **Budžet je po sesiji, ne po korisniku.** To je namjerno: acceptance traži da burst ne utiče na druge sesije, a napadač sa kompromitovanom sesijom ionako ima samo tu sesiju. Račun-širok budžet bi omogućio da jedna sesija ugasi drugu (isti problem koji je W2.48 riješio za purpose).
- **Login-time passkey (`/auth/mfa/passkey/*`) nije diran**: on već ide kroz `LoginAttemptLimiter` (`mfaAttemptKey`), pa bi drugi budžet samo udvostručio brojanje.
- **429 nema `Retry-After` header.** Tijelo nosi kod i poruku; frontend prevodi u „sačekaj minutu". Slanje headera bi zahtijevalo da odgovor prođe kroz kontroler van `mapError` puta i nije dio acceptance-a.
