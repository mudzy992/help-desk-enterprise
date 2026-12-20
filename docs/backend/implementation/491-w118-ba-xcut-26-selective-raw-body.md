# W1.18 — `BA-xcut-26`: selective raw-body retention

**Nalaz:** `BA-xcut-26` (P3) — JSON body parser zadržavao je originalni raw buffer za svaki JSON zahtjev, iako sirove bajtove treba samo potpisani Teams webhook.
**Status:** zatvoreno nakon mergea PR #224 (`1e04c219939cd10bd75f2703ef6823ffb590df86`); master CI run `50665155325` je zelen. PR workflow run `50662904640` imao je E2E pad, ali post-merge E2E nije reproducirao problem.
**DB migracije:** nema.

## 1. Implementacija

Nest bootstrap sada koristi `bodyParser: false` i eksplicitno montira JSON i urlencoded parser poslije W1.16 ingress rate limita. JSON parser zadržava `request.rawBody` samo kada su metoda `POST` i `request.path` tačno `/integrations/teams/messages`; svi ostali JSON requesti se i dalje parsiraju uz postojeći limit `512kb`, ali ne zadržavaju raw buffer na request objektu.

Parser helper ograničava capture na literalni path `/integrations/teams/messages` i POST metodu; route metadata contract test provjerava da Teams controller i parser path ostanu usklađeni. Teams inbound webhook i dalje prima tačne bajtove za simulator HMAC provjeru. URL query ne mijenja `request.path`; druge metode i putanje ne prolaze capture uslov.

Zbog isključenja Nest automatskih parsera, urlencoded parser se eksplicitno registruje sa `extended: true`, čuvajući dosadašnje ponašanje. Redoslijed je: request context/security/request ID/metrics → global ingress limiter → JSON/urlencoded parser → Nest routes; ograničenje body veličine ostaje.

## 2. Dokaz

- Bootstrap integration spec pokreće stvarni Nest/Express HTTP server sa istim parser helperima kao `main.ts`.
- Regularni JSON endpoint prima parsirani body i potvrđuje da `rawBody` nije prisutan.
- Signed Teams route dobija raw bytes samo za tačan path i simulator HMAC prolazi nad originalnim whitespace/newline bajtovima.
- Postojeći limiter-before-parser test i urlencoded body test prolaze.
- Ciljane suiteove: selective route contract + bootstrap + Teams inbound + Teams core **27/27**.
- `nest build` ✓; ESLint nad izmijenjenim fajlovima `--max-warnings=0` ✓.
- PR CI: backend build/test, container/supply-chain, frontend, Docs guard i k6 prošli; E2E critical flows pao u run `50662904640`, pa je i CI gate pao. Log/artifact preuzimanje tog joba vratilo je `EOF`, pa uzrok nije moguće potvrditi iz dostupnih podataka.
- Nezavisni post-merge master CI run [`50665155325`](https://github.com/mudzy992/help-desk-enterprise/actions/runs/50665155325) prošao je cijeli E2E critical flows suite: **28 passed, 0 failed, 0 flaky, 0 skipped**, te CI gate je zelen. Dakle PR E2E neuspjeh nije reproduciran; nema dokaza da je izazvan ovom promjenom, ali se njegov tačan uzrok ne može pripisati.
- Merge commit: [`1e04c219`](https://github.com/mudzy992/help-desk-enterprise/commit/1e04c219939cd10bd75f2703ef6823ffb590df86).

## 3. Granice

Raw body ostaje dostupan isključivo za potpisani Teams webhook path. Ovo ne mijenja body limit, globalni rate limiter, signature algorithm, authn/z, URL routing ili webhook payload. Nema migracije niti DB operacije.
