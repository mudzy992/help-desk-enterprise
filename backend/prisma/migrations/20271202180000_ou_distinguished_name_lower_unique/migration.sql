-- W2.58 (BA-organizational-units-04): DN identitet je case-insensitive **u bazi**.
--
-- Do sada je jedinstvenost distinguished name-a branio samo precheck
-- (`assertOrganizationalUnitIdentityIsAvailable`, `mode: 'insensitive'`) koji se
-- izvršava izvan write transakcije, dok je `@unique` u šemi običan,
-- case-sensitive. Dva paralelna zahtjeva `OU=Sales,DC=local` i
-- `ou=sales,dc=local` oba su vidjela slobodan identitet i oba su se upisala.
--
-- Zašto expression index, a ne nova kolona: indeks važi bez obzira na to kojim
-- putem red nastaje (servis, directory sync, CLI, seed) i ne može se zaobići
-- zaboravljenim upisom ključa. `lower()` je isti ključ koji precheck poredi.
--
-- Kolizijski report: prije kreiranja indeksa migracija imenuje svaki postojeći
-- skup redova koji se razlikuje samo po velikim/malim slovima i prekida se.
-- Tiha normalizacija tuđih podataka nije posao migracije.

DO $ou_dn_case_identity$
DECLARE
  collisions text;
BEGIN
  SELECT string_agg(
           format(
             '%s  →  %s',
             duplicate.canonical_name,
             duplicate.ids
           ),
           E'\n'
         )
    INTO collisions
    FROM (
      SELECT lower("distinguishedName") AS canonical_name,
             string_agg("id", ', ' ORDER BY "id") AS ids
        FROM "OrganizationalUnit"
       GROUP BY lower("distinguishedName")
      HAVING count(*) > 1
    ) AS duplicate;

  IF collisions IS NOT NULL THEN
    RAISE EXCEPTION
      'OrganizationalUnit: DN identitet se razlikuje samo po velikim/malim slovima u % skupova redova; razriješi ih prije primjene ove migracije:% %',
      (SELECT count(*) FROM (
         SELECT 1 FROM "OrganizationalUnit"
          GROUP BY lower("distinguishedName")
         HAVING count(*) > 1
       ) AS groups),
      E'\n',
      collisions;
  END IF;
END
$ou_dn_case_identity$;

CREATE UNIQUE INDEX "OrganizationalUnit_distinguishedName_lower_key"
  ON "OrganizationalUnit" (lower("distinguishedName"));
