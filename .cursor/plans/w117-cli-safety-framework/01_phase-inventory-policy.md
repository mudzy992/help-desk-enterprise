# Faza 1 — CLI inventar i policy matrix

**Status:** implementacija inventara/manifest guard-a je lokalno validirana; potvrda stvarnog izolovanog E2E stacka ostaje otvorena. User je odabrao dedicated checkpoint storage i odobrio tačno jedan migration-order exception: `20280118120000_w117_cli_operation_checkpoints`; exception je lokalno zabilježen u baseline/order/sentinel. Ne daje opću future-prefix dozvolu niti deployment approval.

## Namjera

Uspostaviti tačan scope prije refaktora. Audit §11 kaže „svi CLI-ji“, ali komande imaju različite granice: DB mutacije, čitanje/inventory, verificiranje hash-lanca, bootstrap i test-only setup ne smiju naslijediti isti approval tok samo zato što se pokreću preko Node entrypointa.

## Rad

1. Enumerisati `backend/src/cli/**/*.ts`, `backend/src/seed-database.ts`, `backend/package.json` scripts i operativne runbook/workflow naredbe; razlikovati runnable entrypoint od helper/spec fajla.
2. Za svaki entrypoint evidentirati:
   - komandni naziv i tačan source/build path;
   - `DATABASE_URL` / Redis / filesystem / external side-effect veze;
   - read-only, dry-run/apply, bootstrap ili test-only mode;
   - postojeću target, reason, operator, confirmation i production zaštitu;
   - postojeći audit action/schema, transaction boundaries i error exit code;
   - input source (`argv`, stdin, file, env), PII/secret exposure i redaction;
   - bounded batch/page size, idempotency i resume/checkpoint ponašanje;
   - CI, Docker image i runbook pozivaoce.
3. Sačuvati W1.5 `assets-seed-demo` kao referentni ispravan tok; utvrditi koje postojeće CLI-je već koriste dio `cli-target` / `cli-invocation` / `cli-operator-audit` i koje imaju samo sličan, ali neekvivalentan guard.
4. Označiti `ensure-e2e-actors` kao test-only, pronaći sve pozivaoce i dokazati put njegovog pokretanja u sadašnjem E2E jobu prije dizajna production exclusiona. Zasebno dokazati da su E2E API/UI/DB jedan izolovani, potrošni neprodukcijski stack; dokumentacija izričito zabranjuje usmjeravanje cijelog E2E suitea na produkciju. Ne zaključivati da je DB neprodukcijska samo zato što su actor emaili disposable ili što je veza tunelovana.
5. Klasifikovati `db:seed` kao bootstrap/system-operaciju, bez prebacivanja client/pool plumbing-a (W1.21); zapisati identitet audit aktera i dozvoljeni deployment caller kao eksplicitnu odluku, ne tihu iznimku.
6. Dodati statički guard/manifest koji pada kad DB CLI entrypoint ili package script nije klasifikovan. Read-only komande mogu imati `target=required`, ali ne traže write operatora niti stvaraju lažni apply audit.

## Izlazi i acceptance

- Završeni machine-readable manifest svih kandidata i obrazložena allow/deny/mode matrica.
- Testovi koji dokazuju: svaki file/script je mapiran tačno jednom; nepoznati DB entrypoint, duplicate command id i neklasifikovan side-effect mode ruše gate.
- Dokumentovan E2E provisioning call graph: workflow → pozitivna API target attestation/pinovi → opcionalni fiksni SSH DB tunnel → runner-side/test-only CLI. Implementacija i statički guardi postoje; potvrda stvarnog izolovanog/potrošnog neprodukcijskog stacka i live E2E izvršavanje ostaju acceptance gateovi. Produkcijski ili neprovjeren target je negativan slučaj, ne fallback.
- Storage direction: user je 2026-10-29 odabrao dedicated persisted checkpoint store; `AuditLog` ostaje audit evidence. User je odobrio samo `20280118120000` za W1.17; checker ga pinna tačnim migration imenom i nastavlja odbijati svaki drugi future prefix. Approval se odnosi samo na chronology, ne na DB deployment.