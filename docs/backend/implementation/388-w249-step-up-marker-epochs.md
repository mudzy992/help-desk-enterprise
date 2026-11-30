# W2.49 — `BA-security-05`: marker je vezan za credential i authorization epoch

**Datum:** 2026-12-09 · **Nalaz:** `BA-security-05` (P2, `security`) · **Status:** zatvoreno · **Veličina:** M

## 1. Nalaz

Marker je bio `sha256("passkey-step-up:<credentialRowId>")`, a `consumeFreshConfirmation` je pitao
samo **postoji li ključ**. Sve što se promijenilo poslije potvrde — uklonjen passkey, promijenjena
rola, deaktiviran račun — nije imalo nikakav uticaj: marker je ostajao važeći do isteka TTL-a
(2 minute) i mogao je potvrditi privilegovanu akciju koju akter u međuvremenu više nije smio
izvršiti. Sesijski opoziv je pokriven session guardom na ulazu u zahtjev, ali ništa nije vezivalo
marker za stanje **u trenutku** potrošnje.

## 2. Korekcija

Marker je sada strukturisan, verzionisan zapis (`backend/src/modules/security/step-up-marker.ts`):

```json
{
  "v": 1,
  "subjectId": "clx…",
  "credentialRowId": "clp…",
  "authzVersion": 4,
  "issuedAt": "2026-12-09T10:00:00.000Z"
}
```

- `IdentityPasskeyService.verify` upisuje marker sa **aktuelnim** `User.authzVersion` subjekta
  (i odbija potvrdu ako je račun u međuvremenu neaktivan ili nestao).
- `consumeFreshConfirmation(sessionId, purpose, subjectId)` (novi treći parametar) prvo atomski
  konzumira ključ, pa poredi zapis sa **aktuelnim** stanjem u jednoj paralelnoj provjeri:
  subjekt je aktivan, `authzVersion` je nepromijenjen, credential red još postoji i pripada tom
  subjektu, i marker je izdat za tog subjekta. Sve prolazi tek ako se ništa nije pomjerilo.
- `authzVersion` je isti epoch koji `W2.44`/`W2.43` bumpaju na svaku izmjenu role, deaktivaciju i
  premještaj, pa jedan broj pokriva role i lifecycle bez novog mehanizma invalida.
- Semantika ishoda je eksplicitna: **`false` = nema dokaza** (potrošač pada na TOTP kod, što je
  legitiman fallback), a **greška zavisnosti se propagira** — `StepUpPolicyService` je već hvata i
  odbija zahtjev, pa dvosmislena potrošnja nikad tiho ne padne na drugi faktor.
- Zapis bez verzije (stari hash) je nevažeći: parse ga odbija, pa marker izdat prije deploya ne
  produžava život kroz rolling restart. Cijena je jedan TOTP unos u tom prozoru — dokumentovano.

Sesijski opoziv ostaje pokriven `SessionAuthenticationGuard`-om: potrošnja se dešava unutar
autentifikovanog zahtjeva, pa je opozvana sesija odbijena prije ijednog čitanja markera.

## 3. Dokazi

| Provjera | Rezultat |
| --- | --- |
| `step-up-marker.spec.ts` | **4** — round-trip, odbijanje svega što nije verzionisan zapis (stari hash, `v: 2`, prazan subjekt, ne-ceo `authzVersion`, nevalidan `issuedAt`), prihvatanje tačno izdatog stanja, fail-closed na svaku promjenu (credential obrisan, credential tuđi, epoch pomjeren, račun deaktiviran, marker tuđi) |
| `identity-passkey.service.spec.ts` | **12** — novi: marker pada poslije brisanja credentiala, poslije `authzVersion` bumpa, poslije deaktivacije, kad credential pripada drugom subjektu, kad se marker preda drugom subjektu, i kad je u store-u stari hash |
| `step-up-policy.service.spec.ts` | **6** — potrošnja ide sa subjektom kojeg je politika upravo autorizovala |
| `security-rate-limits.service.spec.ts`, `bulk-password-reset.service.spec.ts` | **24** — potrošnja je vezana za `subjectId` i u oba privilegovana toka |
| `security` + `privacy` + `authentication` | **84 suite / 636 testova** prolazi (43 preskočena: integracioni bez baze) |

## 4. Granica

- Marker i dalje živi u Redis-u sa TTL-om od 2 minute; epoch provjera je sinhrona sa potrošnjom, ne
  event-driven invalidacija. To je dovoljno za acceptance („credential removal, role change i
  session revocation između verify i consume uzrokuju fail-closed“), jer svaka od tih promjena
  mijenja ili `authzVersion` ili sam credential red.
- `step-up-policy.integration.spec.ts` (CI) koristi double za potrošnju i prolazi nepromijenjen.
- Rollout: markeri izdate stare verzije postaju nevažeći. Nema migracije podataka — marker je
  kratkotrajan keš, ne trajni zapis.
