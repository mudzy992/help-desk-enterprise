# Runbook — `OrganizationalUnit` DN kolizija blokira release migraciju

**Veze:** [`W2.58`](../../docs/backend/implementation/399-w258-ba-organizational-units-04-dn-case-identity.md), migracija
`backend/prisma/migrations/20271202180000_ou_distinguished_name_lower_unique`, upit
[`ops/sql/ou-case-collisions.sql`](../sql/ou-case-collisions.sql)

## Kako se manifestuje

Deploy stane, a javni `/health` odgovara **503** (Coolify/Traefik: nema zdravog containera) — ne 200 sa starim
`commit`-om. Na GitHubu to izgleda kao crven posao `E2E critical flows` na koraku *Wait for the merged revision to
be deployed*, sa porukom tipa:

```
health answered 503 (41 probe(s), 424 s). The stack never reported the merged commit; the deploy failed,
is still running, or Coolify built another revision. The browser gate did not run.
```

`/health` sam po sebi ne vraća 503 (čista liveness ruta), pa 503 znači da **proces nije živ**. Slika pokreće
release migracije kroz `scripts/run-release-migrations.mjs` (`ENTRYPOINT` u `backend/Dockerfile`), a taj skript
izlazi sa kodom 1 ako `prisma migrate deploy` padne — pa se container ne digne.

## Uzrok

Migracija namjerno **odbija** da napravi case-insensitive unique indeks ako u tabeli već postoje dva reda čiji se
`lower("distinguishedName")` poklapa (upravo duplikati koje je `BA-organizational-units-04` i opisivao). To nije
greška migracije — to je report. Ali znači da deploy ostaje blokiran dok se duplikat ne razriješi.

## Dijagnoza

Coolify → deploy log za taj commit: `migration` kontejner ispisuje exception sa kanonskim DN-om i ID-jevima svih
redova u koliziji. Ako log nije pri ruci, isti spisak daje read-only upit (pokreni kao **migrator**, ne runtime
rola):

```bash
psql "$MIGRATION_DATABASE_URL" -f ops/sql/ou-case-collisions.sql
```

### Druga mogućnost: zaglavljeni advisory lock

`run-release-migrations.mjs` traži `pg_try_advisory_lock(7214902117)` i **odmah pada** ako ga ne dobije (bez
čekanja). Ako je prethodni migrator ubijen bez `pg_advisory_unlock`, ključ ostaje u sesiji koja još visi i svaki
novi deploy padne sa `another release migrator owns the advisory lock` — bez ikakve veze sa podacima:

```sql
SELECT l.pid, l.granted, a.state, a.query_start, a.application_name
  FROM pg_locks l JOIN pg_stat_activity a ON a.pid = l.pid
 WHERE l.locktype = 'advisory' AND l.objid = 7214902117;
```

Ako postoji sesija sa `application_name = 'service-desk-release-migrator'` koja ne radi ništa, prekini je
(`SELECT pg_terminate_backend(<pid>)`) i ponovi deploy. U logu se ta dva slučaja razlikuju po prvoj liniji:
kolizija imenuje DN i ID-jeve, lock kaže `advisory lock`.

## Razrješenje (jedan od dva, oba svjesna)

1. **Spoji duplikate** — zadrži red koji stvarno koriste korisnici/grupe/tiketi (upit pokazuje brojače), pa
   preusmjeri zavisnosti na njega i obriši drugi (ili mu promijeni ime i DN tako da identitet bude stvarno drugi).
2. **Preimenuj mlađi red** — ako su oba reda stvarno u upotrebi, promijeni mu `name`, `distinguishedName` i
   `ouPath` (i djecu, ako ih ima) kroz aplikaciju, ne SQL-om, da revizija i katalog ostanu konzistentni.

Nakon toga ponovi deploy. Migracija će proći, indeks će nastati, a `/health/ready` će vratiti 200 kad šema bude na
očekivanoj migraciji.

## Provjera

```sql
SELECT indexname FROM pg_indexes
 WHERE tablename = 'OrganizationalUnit'
   AND indexname = 'OrganizationalUnit_distinguishedName_lower_key';
```

i jedan kontrolni upis (mora pasti):

```sql
INSERT INTO "OrganizationalUnit" ("id","name","type","distinguishedName","ouPath")
VALUES ('runbook_probe','probe','SECTOR','OU=Probe,DC=runbook','/runbook/probe');
INSERT INTO "OrganizationalUnit" ("id","name","type","distinguishedName","ouPath")
VALUES ('runbook_probe2','probe','SECTOR','ou=probe,dc=runbook','/runbook/probe');
-- očekivano: duplicate key value violates unique constraint
--             "OrganizationalUnit_distinguishedName_lower_key"
```

Obriši probe redove (`DELETE ... WHERE id IN ('runbook_probe','runbook_probe2')`).

## Šta NE raditi

- Ne uklanjaj indeks iz migracije da bi deploy prošao — time se vraća tačno stanje koje nalaz opisuje.
- Ne normalizuj DN-ove naslijepo (`UPDATE ... SET "distinguishedName" = lower(...)`) — menja identitet koji LDAP
  sync i `ouPath` koriste, i može sudariti roditelja sa djetetom.
- Ne diži `statement_timeout`/`lock_timeout` u `run-release-migrations.mjs`: pad nije bio do vremena.
