# W3.29 — `BA-config-versioning-06`: scope odlučuje šta se skuplja, primjenjuje i provjerava

**Datum:** 2026-12-06
**Nalaz:** [`BA-config-versioning-06`](../audits/30-config-versioning.md#7-concurrency-i-stanje-verzija) (P1, `config-versioning`)
**Veze:** [`W3.28`](425-w328-ba-config-versioning-05-per-domain-apply-parity.md) (ugovor po domenu je mjesto gdje se scope priključuje), [`W3.27`](424-w327-ba-config-versioning-04-single-active-activation.md) (ista transakcija)

## 1. Nalaz

`scopes` su postojali, upisivali se u snapshot i koristili **samo u validaciji**. Sve ostalo ih je ignorisalo:

| faza | prije |
| --- | --- |
| collect | čita **sve** tabele, bez obzira na scope |
| validate | poštuje scope (`validateConfigSnapshot`) |
| diff | poredi sve sekcije |
| apply | piše **sve** domene, bez obzira na scope |
| parity (W3.28) | provjerava sve domene |

Posljedica je bila ozbiljna, ne kozmetička: instalacija koja verzionira samo `settings` dobijala je **replace** routing faze — snapshot bez routing sekcije briše **sva** routing pravila. Isto tako, paket iz drugog okruženja primjenjivao je katalog i šablone koje ova instalacija uopšte ne upravlja.

## 2. Odluka: jedna funkcija, četiri pozivaoca, i presjek

Regula je zapisana u `config-versioning-scopes.ts`:

- scope → domeni koje posjeduje (`service_catalog` i `service_forms` dijele `catalog`, `templates` je svoj domen);
- **efektivni scope = presjek** scope-a iz snapshot-a i konfigurisanog scope-a. Presjek, a ne jedna strana: snapshot sa `settings` nema routing sekciju, pa bi primjena pod širim scope-om obrisala pravila; a paket iz drugog okruženja nosi domene koje ova instalacija ne upravlja.

Sve četiri faze sada pitaju istu funkciju:

| faza | poslije |
| --- | --- |
| collect | `projectConfigSnapshotToScopes` — snapshot nosi samo sekcije svog scope-a; bez `catalog` scope-a nema ni `catalogStateHash` |
| validate | `assertConfigActivationAllowed(..., scopes)` — validira efektivni scope, ne konfigurisani |
| diff | oba snapshot-a se projektuju na efektivne domene prije poredjenja (ekran ne obećava izmjene koje se ne mogu desiti) |
| apply | `applyConfigSnapshot(..., { domains })` — domen van scope-a se **ne dira**: ni upis, ni replace, ni brisanje |
| parity | `verifyAppliedConfigSnapshot(..., { domains })` — provjerava tačno ono što je apply dodirnuo |

`persistActivatedConfigVersion` prima `domains` i prosljeđuje ih u apply i parity; `activate` i `rollback` ih računaju na jednom mjestu. Ako je presjek prazan, aktivacija se odbija sa `NO_DOMAIN_IN_SCOPE` (`CONFIG_VALIDATION_FAILED`, `context.reason = 'no-domain-in-scope'`) — verzija koja ne opisuje nikakvu izmjenu ne smije postati ACTIVE.

## 3. Šta API sada kaže

- `GET /config-versions/apply-contract` dobija `scopePolicy`: ugovor važi samo za domene u scope-u; replace domen van scope-a nije brisanje, nego „ne diraj".
- `GET /config-versions/:id/apply-plan` dobija `scopes` (efektivni) i `inScope` po domenu; van-scope domeni imaju nula promjena po konstrukciji.

## 4. Redoslijed u transakciji (nepromijenjen)

```
lock (W3.27) → čitanje kandidata → prethodni ACTIVE
→ apply samo za domene u scope-u (W3.29) → parity samo za te domene (W3.28)
→ demote prethodnog → CAS promocija (W3.27) → change log → audit
```

## 5. Dokaz

| nivo | fajl | šta pokriva |
| --- | --- | --- |
| unit | `config-versioning-scopes.spec.ts` (4) | mapiranje scope→domen (uključujući dva catalog scope-a i nepoznat token), presjek u oba smjera, prazan presjek, `isConfigApplyDomainInScope` |
| unit | `apply-config-snapshot-scopes.spec.ts` (3) | van-scope domeni se **ne pozivaju**; parity dobija isti set; bez `domains` sve se primjenjuje (ne-aktivacioni pozivaoci) |
| unit | `project-config-snapshot-to-scopes.spec.ts` (3) | prazne sekcije za van-scope, catalog+forms zajedno, identitet za pun scope |
| unit | `assert-config-activation-has-domain.spec.ts` (2) | prihvata neprazan set; odbija prazan uz `NO_DOMAIN_IN_SCOPE` i kontekst |
| unit | `build-config-apply-plan.spec.ts` (+1) | `inScope: false` i nula promjena za domen van scope-a; `scopes` u planu |
| unit | `verify-applied-config-snapshot.spec.ts` (+1) | van-scope routing red ne obara parity |
| unit | `collect-config-snapshot.spec.ts` (+1) | snapshot sa `['settings']` nema routing/SLA/katalog/šablone ni `catalogStateHash` |

## 6. Šta ostaje otvoreno

- `-03` (isključena validacija označava DRAFT validnim) — `W3.30`.
- `-07` (export bez step-upa) — `W3.31`.
- `-08` (`nextVersionNumber` read-max race), `-09` (validate/status CAS), `-10` (rollback `create` van transakcije) — isti mehanizam, po planu.
- Collect i dalje **čita** sve delegacije pa projektuje; preskakanje samih upita je optimizacija koja traži razdvajanje `collectConfigSnapshot` na domenske čitače i nije potrebna za tačnost.

## 7. Napomena o CI-ju (flake, ne regresija)

Prvi PR run je pao na `09-config-ops` sa **`Test timeout of 180000ms exceeded`** — bez ijedne asercije, na build-u koji je 40 minuta prije toga bio zelen na master gate-u (28 testova). Triaža istog spec-a na istom deploy-u (`specs=09`) prošla je iz prve (`1 passed`). Zaključak: 180 s je potrošeno na dijeljeni stack pod paralelnim spec-ovima, ne na config-versioning; spec je ponovo pokrenut kroz novi run, ne kroz „rerun" (run se ne može replay-ovati).
