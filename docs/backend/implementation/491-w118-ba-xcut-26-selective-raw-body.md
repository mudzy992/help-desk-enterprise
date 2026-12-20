# W1.18 — `BA-xcut-26`: selective raw-body retention

**Nalaz:** `BA-xcut-26` (P3) — JSON body parser zadržavao je originalni raw buffer za svaki JSON zahtjev, iako sirove bajtove treba samo potpisani Teams webhook.
**Status:** implementacija je u toku na PR #224; lokalni acceptance je zelen, PR CI se čeka.
**DB migracije:** nema.

## 1. Implementacija

Nest bootstrap sada koristi `bodyParser: false` i eksplicitno montira JSON i urlencoded parser poslije W1.16 ingress rate limita. JSON parser zadržava `request.rawBody` samo kada su metoda `POST` i `request.path` tačno `/integrations/teams/messages`; svi ostali JSON requesti se i dalje parsiraju uz postojeći limit `512kb`, ali ne zadržavaju raw buffer na request objektu.

Ruta je jedan izvor istine: controller prefix `integrations/teams`, suffix `messages` i parser path sastavljaju se iz istih konstanti. Teams inbound webhook i dalje prima tačne bajtove za simulator HMAC provjeru. URL query ne mijenja `request.path`; druge metode i putanje ne prolaze capture uslov.

Zbog isključenja Nest automatskih parsera, urlencoded parser se eksplicitno registruje sa `extended: true`, čuvajući dosadašnje ponašanje. Redoslijed je: request context/security/request ID/metrics → global ingress limiter → JSON/urlencoded parser → Nest routes; ograničenje body veličine ostaje.

## 2. Dokaz

- Bootstrap integration spec pokreće stvarni Nest/Express HTTP server sa istim parser helperima kao `main.ts`.
- Regularni JSON endpoint prima parsirani body i potvrđuje da `rawBody` nije prisutan.
- Signed Teams route dobija raw bytes samo za tačan path i simulator HMAC prolazi nad originalnim whitespace/newline bajtovima.
- Postojeći limiter-before-parser test i urlencoded body test prolaze.
- Ciljane suiteove: selective route contract + bootstrap + Teams inbound + Teams core **27/27**.
- `nest build` ✓; ESLint nad izmijenjenim fajlovima `--max-warnings=0` ✓.

## 3. Granice

Raw body ostaje dostupan isključivo za potpisani Teams webhook path. Ovo ne mijenja body limit, globalni rate limiter, signature algorithm, authn/z, URL routing ili webhook payload. Nema migracije niti DB operacije.
