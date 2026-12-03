# W3.28 — `BA-config-versioning-05`: apply po domenu ima ugovor, a ACTIVE ima dokaz

**Datum:** 2026-12-06
**Nalaz:** [`BA-config-versioning-05`](../audits/30-config-versioning.md#7-apply-i-rollback) (P1, `config-versioning`)
**Veze:** [`W3.27`](424-w327-ba-config-versioning-04-single-active-activation.md) (ista transakcija, sada i sa parity provjerom)

## 1. Nalaz

Apply faza je bila mješavina tri različita ponašanja koja nigdje nisu bila zapisana:

| domen | šta je kod stvarno radio |
| --- | --- |
| settings | `upsert` po ključu; **tiho preskače** ključeve koje registry ne poznaje i sve `secret` postavke |
| routing | **replace** — `deleteMany()` pa `createMany()`; prazna lista pravila briše sva pravila |
| sla | `upsert` kalendara i profila, **replace** djece (praznici kalendara), `upsert` + `delete notIn` za pravila, eskalacije i matricu |
| catalog | `upsert` servisa i formi uz state-hash preduslov |
| templates | `upsert` dijeljenih šablona i playbooka po `id` |

Posljedice su bile dvije, obje nevidljive iz UI-ja:

1. **Operater nije mogao znati šta će se obrisati.** Aktivacija snapshot-a sa praznom listom routing pravila briše sva pravila — a ekran je prije aktivacije govorio samo „n izmjena".
2. **`ACTIVE` nije bio dokaz parityja.** Ako je bilo koja faza tiho preskočila red (nepoznat ključ postavke, `secret` vrijednost, buduća grana koja „nastavi" na grešci), verzija bi bila ACTIVE, a baza ne bi odgovarala snapshotu. Rollback bi onda vraćao stanje koje nikad nije postojalo.

## 2. Odluka: ugovor je podatak, parity je provjera u transakciji

**Ugovor** (`config-apply-contract.ts`) je tabela, ne proza. Za svaki domen piše: `mode` (`upsert` / `replace` / `upsert-with-child-replace`), tabele koje faza piše, šta može obrisati, **razloge** za preskakanje i način na koji se parity dokazuje (`exact` / `hash` / `set`). Ista tabela se servira kroz `GET /config-versions/apply-contract`, koristi je preflight plan i pinuje je spec — domen koji promijeni ponašanje bez promjene ugovora pada test, ne kupac.

**Preflight plan** (`GET /config-versions/:id/apply-plan`) je isti diff koji UI već prikazuje, projektovan po domenu na ugovor: koliko se redova dodaje, mijenja i **briše**, koji se redovi preskaču i zašto, da li bi validacija blokirala aktivaciju, i koje sekcije snapshot-a se **nikad** ne primjenjuju (`references` — OU i grupe su kontekst). Ništa se ne piše.

**Parity** (`verify-applied-config-snapshot.ts`) je zadnji korak `applyConfigSnapshot`, **unutar** aktivacione transakcije i prije promocije kandidata. Čita kroz isti transakcioni klijent (dakle vidi tačno ono što će se commit-ovati) i poredi:

- settings — svaki ključ koji bi apply upisao, polje po polje (`value`, `scope`, `isSecret`);
- routing — cijeli set pravila, jer faza radi replace;
- sla — kalendari (sa praznicima), profili, pravila, eskalacije i matrica; za replace tabele i „ništa drugo nije preostalo";
- catalog — `catalogStateHash` preko `Service`/`FormVersion` redova (legacy snapshot bez hash-a se preskače: nema se s čim porediti);
- templates — identitet i `isActive` za šablone i playbookove.

Neslaganje → `ConfigVersioningError(CONFIG_APPLY_PARITY_MISMATCH)` sa `details: [{code, path, message}]` (do 50 stavki) → **409**, transakcija se rollback-uje, kandidat ostaje `SHADOW`/`VALIDATED`.

## 3. Zašto 409, a ne novi 500

Isti razlog kao `CONFIG_STALE` u W3.27: poruka mora reći operateru šta da uradi. „Nije aktivirano, stanje se ne poklapa, provjeri zapis" je akcija; 500 je poziv u pomoć. Frontend mapira kod na `configVersions.errorParity` (bs/en).

## 4. Redoslijed unutar transakcije

```
lock (W3.27) → čitanje kandidata → prethodni ACTIVE
→ apply po domenu (settings → sla → catalog → routing → templates)
→ parity read-back (W3.28)
→ demote prethodnog → CAS promocija (W3.27)
→ change log → audit
```

Parity je **prije** demote-a i promocije, pa neuspjeh ne ostavlja ni djelimično pomjereno stanje: sve se odbija ili sve prolazi.

## 5. Dokaz

| nivo | fajl | šta pokriva |
| --- | --- | --- |
| unit | `config-apply-contract.spec.ts` (3) | svaki domen ima ugovor i parity strategiju; routing je `replace` i briše, settings ne briše i ima dva dokumentovana skip razloga; svaka sekcija snapshot-a je ili primijenjena ili eksplicitno „ne primjenjuje se" |
| unit | `build-config-apply-plan.spec.ts` (3) | brojevi po domenu iz stvarnog diff-a; preskočene postavke imenovane sa razlogom; `activationReady` prati `blockActivationOnError` |
| unit | `verify-applied-config-snapshot.spec.ts` (6) | prolaz kad baza odgovara snapshotu; odbijanje kad postavka nije upisana, kad je routing pravilo preživjelo replace, kad se catalog hash ne poklapa; `secret` postavka se ne traži; **SLA profil koji snapshot ne imenuje je dozvoljen** jer ga apply ne briše |
| frontend | `config-version-helpers.spec.ts` | `CONFIG_APPLY_PARITY_MISMATCH` → `configVersions.errorParity` |
| API | `GET /config-versions/apply-contract`, `GET /config-versions/:id/apply-plan` | ugovor i plan bez ijednog upisa |

## 6. Šta ostaje otvoreno

- `-06` (scopes ne ograničavaju collect/apply) — sljedeći paket; ugovor iz ovog paketa je mjesto gdje se scope filter prirodno priključuje.
- `-08` (`nextVersionNumber` read-max race), `-09` (validate/status CAS), `-10` (rollback `create` van transakcije) — isti mehanizam, ostaju po planu.
- Strogost poredjenja prati **apply**, ne domen: samo tabele koje faza stvarno zamjenjuje (`delete notIn`) traže „ništa drugo nije preostalo" — routing pravila, SLA pravila i eskalacije. Kalendari, profili i matrica se samo `upsert`-uju, pa dodatni živi red tamo nije parity greška; matrica se poredi po prirodnom ključu (`impact`+`urgency`), jer `upsert` po tom ključu čuva `id` reda koji je već postojao.
Parity za `templates` je `set` (identitet + `isActive`), ne `exact`: tijelo šablona je već zaštićeno vlastitim writer-om i njegovo poredjenje bi značilo dupliranje normalizacije. Ako se pokaže potreba, ugovor ima polje `parity` tačno za tu promjenu.
