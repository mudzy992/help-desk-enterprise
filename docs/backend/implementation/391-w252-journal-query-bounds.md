# W2.52 — `BA-security-08`: identifikatori sigurnosnog journala imaju granice i ugovor

**Datum:** 2026-12-12 · **Nalaz:** `BA-security-08` (P2, `security` + `audit-log`) · **Status:** zatvoreno · **Veličina:** S

## 1. Nalaz — i šta je od njega stvarno ostalo

Audit je tvrdio: `cursor`, `action` i `userId` imaju `MinLength(1)` ali **ne** `MaxLength`, action regex
ograničava prefiks a ne veličinu, i cursor je nepotpisan blob. Prvi korak je bio izmjeriti, ne
ponoviti:

- **dužine su već bile ograničene.** DTO je koristio zajedničke konstante audit modula
  (`auditCursorMaxLength` 256, `auditOpaqueIdMaxLength` 128, `auditCursorPattern`), pa je taj dio
  auditovog teksta bio zastario — ono što je nedostajalo nije bila granica, nego **ugovor**;
- **`action` je bio obrazac, ne katalog.** `^auth\.[A-Za-z0-9._-]+$` propušta `auth.not_a_real_action`:
  128 znakova proizvoljnog teksta koji ulazi u `where: { action }` kao legitiman filter. UI nudi select
  od 18 registrovanih akcija, API je prihvatao bilo šta što počinje sa `auth.`;
- **`userId` je bio "opaque id", ne korisnički id.** Isti obrazac je propuštao e-mail, session id ili
  proizvoljan tekst do 128 znakova u `OR: [{ entityId }, { actorUserId }]`;
- **nije bilo granice za zahtjev kao cjelinu** — samo po polju;
- **cursor nije bio potpisan i nije bio vezan za filter.** Potpisani envelope nije postojao, a token
  izdati za jedan filter mogao se vratiti uz drugi;
- **i najkonkretnije: ruta je vraćala `500`, ne `400`.** `AuditLogError` nije `HttpException`, a
  `SecurityAuditLogController.list` ga nije mapirao, pa je odbijeni cursor završavao u globalnom
  filteru kao interni `500 INTERNAL_ERROR` — dokumentacija je tvrdila `400`, kod nije.

Acceptance iz audita (`oversized/malformed vrijednosti daju 400 prije repository poziva`) zato nije
bio ispunjen ni za jedan od tri slučaja koja pominje.

## 2. Korekcija

### 2.1 Katalog umjesto obrasca (`security-journal-query.ts`)

```ts
export const securityJournalActions = [...new Set(
  Object.values(auditLogActions).filter((action) => action.startsWith('auth.')),
)].sort();
export const securityJournalActionMaxLength = max(length of catalog);
```

DTO sada traži `@IsIn(securityJournalActions)` i `@MaxLength(securityJournalActionMaxLength)`: filter
može biti samo akcija koja **postoji** u registru. `auth.not_a_real_action`, `auth.` i
`auth.login_failed.extra` su `400` prije upita — ne zato što su "ružni", nego zato što ne mogu biti
rezultat nijednog zapisa.

### 2.2 `userId` je cuid (`@Matches(cuidParamPattern)`)

W2.45 je uveo `CuidParamPattern` za `:userId` rute (`User.id @default(cuid())`). Journal sada koristi
isti ugovor za filter: e-mail, session id, tekst i predugačak string padaju na transportu, prije nego
što `listAuthPage` sastavi `entityId OR actorUserId`.

### 2.3 Budžet za cijeli URL (`security-journal-query.guard.ts`)

Granica po polju ne kaže ništa o zahtjevu: duplirani ili dopunjen parametar može biti proizvoljno
velik. `SecurityJournalQueryGuard` mjeri **sirovi URL** i računa budžet kao zbir granica polja:

```
?take=           1 + 5 + 3      (max stranica je trocifrena)
&cursor=         8 + 256
&action=         8 + 31         (najduža registrovana akcija)
&userId=         8 + 29         (gornja granica cuid obrasca)
--------------------------------
query            349
path + query     369            = securityJournalRequestMaxLength
```

Guard ide **poslije** session i role guarda (anonimni poziv ostaje `401`, ne uči budžet) i **prije**
`ValidationPipe`-a, pa se odbijanje dešava prije nego što se query uopšte parsira — isti argument koji
koristi search budžet (W7.59). Odgovor je `400 AUDIT_INVALID_QUERY` sa standardnim tijelom.

### 2.4 Potpisan i za filter vezan cursor (`audit-log/security-journal-cursor.ts`)

Envelope v2: `{ v: 2, id, f, s }`, base64url.

- `f` — `sha256("action\0userId")` skraćen na 16 hex znakova: token izdat za jedan filter **nije**
  token za drugi;
- `s` — `HMAC-SHA256(secret, "v2|id|f|journal-cursor")`, poređenje u konstantnom vremenu;
- ključ je postojeći `private.auth.jwtSigningSecret` preko `JwtSigningSecretLoader`-a (isti obrazac kao
  RBAC preview token) — bez novog secreta i bez novog skladišta.

Verifikacija se dešava u `AuditLogService.listAuthSecurityEvents` **prije** `repository.listAuthPage`,
pa lažan, skraćen ili recikliran token ne košta nijedan upit. Ako ključ nije dostupan, paginacija se
**ne** nudi naslijepo: odgovor je `503 AUDIT_CURSOR_UNAVAILABLE`, a prva stranica (koja ne nosi token)
i dalje radi. Stari nepotpisani envelope se odbija (`v`/ključevi se ne poklapaju) umjesto da se
reinterpretira — token je ionako kratkotrajan, pa deploy poništava samo paginaciju u toku.

### 2.5 Ruta sada govori `400`

`SecurityAuditLogController.list` mapira `AuditLogError` kroz `mapAuditLogError`, pa je odbijeni cursor
`400 AUDIT_INVALID_CURSOR` sa kodom u tijelu — ono što je dokumentacija oduvijek tvrdila. Nepoznata
greška se **ne** maskira u audit kod (test to pinuje).

## 3. Dokazi

| Provjera | Rezultat |
| --- | --- |
| `security-journal-cursor.spec.ts` (novi) | **8** — round-trip; token ≤ 256 i u base64url alfabetu; tuđi filter odbijen; zamijenjen `id` odbijen; potpis drugim ključem odbijen (i prihvaćen ključem koji ga je izdao); stari nepotpisani envelope odbijen; prevelik/prazan/neispravan token odbijen — svaki sa `AUDIT_INVALID_CURSOR` |
| `security-journal-query.spec.ts` (novi) | **7** — katalog = tačno 18 registrovanih `auth.*` akcija (sortirano, bez duplikata, max dužina iz kataloga); budžet izveden iz granica polja; najveći legitiman URL prolazi, jedan znak preko pada; tuđi path ne posuđuje budžet; guard propušta/odbija sa `400 AUDIT_INVALID_QUERY`; `url` fallback |
| `security-audit-log.controller.spec.ts` | **24** (sa 16) — `userId` mora biti cuid (e-mail/session id/tekst/predugačko → `400`), `action` mora biti u registru (`auth.not_a_real_action`, `auth.`, `auth.login_failed.extra`, predugačko → `400`), odbijeni cursor → `400 AUDIT_INVALID_CURSOR` (ranije `500`), neočekivana greška se propagira, potpisan `nextCursor` vezan za filter, tuđi/lažni cursor odbijen **bez** repository poziva, nedostupan ključ → `503 AUDIT_CURSOR_UNAVAILABLE` uz prvu stranicu koja i dalje radi |
| `security` + `audit-log` moduli | **36 suite / 220 testa** prolazi (4 integracione suite preskočene bez `PRIVACY_IT_DATABASE_URL`) |
| Gate-ovi | `nest build`, ESLint `--max-warnings=0`, `wiring:check` (**99 controllera / 637 ruta**), route coverage **142/350** bez promjene baseline-a, `db:migration-policy:check` (**131**, bez nove migracije), `check-api-error-i18n`, `check-docs-content`, `audit:traceability` |

## 4. Granica

- **Nema šeme i nema migracije.** Sve je transportni i servisni ugovor; nijedan red se ne mijenja.
- **OU-scoped `/audit-logs` zadržava nepotpisani cursor.** Taj ugovor je zatvoren u `BA-audit-log-10` i
  nije predmet ovog nalaza; potpisivanje je uvedeno samo tamo gdje nalaz imenuje identifikatore
  (journal). Ako se ikada bude tražilo isto za OU listu, `security-journal-cursor.ts` je šablon.
- **Token nema `exp`.** Vrijedi dokle god je filter isti i ključ isti; paginacija je kratkotrajna po
  prirodi, a rotacija ključa poništava sve tokene odjednom.
- **Budžet se mjeri na sirovom URL-u.** Prihvaćeni alfabet (base64url, `.`, alfanumerika) klijent ne
  procent-encodira, pa je mjerenje tačno; klijent koji bi encodirao `.` kao `%2E` potrošio bi budžet
  brže i dobio `400` — prihvaćen, dokumentovan kompromis.
- `BA-security-09` (kritične concurrency/failure grane bez test dokaza) ostaje otvoren — `W2.53`.
