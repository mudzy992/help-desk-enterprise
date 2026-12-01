-- W2.58 (`BA-organizational-units-04`) — read-only report.
--
-- Migracija `20271202180000_ou_distinguished_name_lower_unique` kreira unique
-- indeks nad `lower("distinguishedName")` i, ako u bazi postoje skupovi redova
-- koji se razlikuju samo po velikim/malim slovima, PREKIDA SE sa reportom.
-- Tiha normalizacija tuđih podataka nije posao migracije.
--
-- Ova skripta je isti upit bez prekidanja: pokaži kolizije, pa odluči koji red
-- ostaje. Pokreni kao migrator (isti URL kao MIGRATION_DATABASE_URL), jer
-- runtime rola ima samo DML.
--
-- Poslije odluke provjeri da indeks postoji:
--   SELECT indexname FROM pg_indexes
--    WHERE tablename = 'OrganizationalUnit'
--      AND indexname = 'OrganizationalUnit_distinguishedName_lower_key';

WITH collisions AS (
  SELECT lower("distinguishedName") AS canonical_name
    FROM "OrganizationalUnit"
   GROUP BY lower("distinguishedName")
  HAVING count(*) > 1
)
SELECT u."id",
       u."name",
       u."type",
       u."distinguishedName",
       u."ouPath",
       u."parentId",
       u."createdAt",
       (SELECT count(*) FROM "User" us WHERE us."organizationalUnitId" = u."id")   AS users,
       (SELECT count(*) FROM "Group" g WHERE g."organizationalUnitId" = u."id")    AS groups,
       (SELECT count(*) FROM "OrganizationalUnit" child WHERE child."parentId" = u."id") AS children
  FROM "OrganizationalUnit" u
  JOIN collisions c ON lower(u."distinguishedName") = c.canonical_name
 ORDER BY c.canonical_name, u."createdAt", u."id";
