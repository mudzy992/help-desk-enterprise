/**
 * W2.37d — jedan invariant za sve tri putanje (create / update / delete).
 *
 * Katalog (`ManualDirectoryOrganizationalUnit`) je **mirror** stabla
 * (`OrganizationalUnit`), ne drugi izvor istine. W2.36c/W2.37c su tu granicu
 * pomjerili tri puta i svaki put je nešto ostalo na staroj strani:
 *
 * - create je pravio red u katalogu sa DN-om koji stablo ne koristi
 *   (`INVALID_SCOPE` zauvijek, jer nijedan read ne prihvata taj opseg);
 * - update je mijenjao stablo, a mirror je ostajao na starom `ouPath`-u
 *   (korisnici vezani na stari put nestaju iz scope-a);
 * - delete je brisao stablo, a red u katalogu je ostajao kao sablasni opseg.
 *
 * Postojeći specovi su svaki provjeravali **svoj** put i svoju kolonu. Zajednički
 * invariant je zato ovdje, da se ista tvrdnja ne prepisuje tri puta i da se ne
 * zaboravi nijedna kombinacija (npr. rename parenta pomjeri i dijete, pa se oba
 * reda moraju pomjeriti).
 */

export type MirrorUnit = {
  readonly id: string;
  readonly distinguishedName: string;
  readonly ouPath: string;
  readonly name?: string;
};

export type MirrorCatalogRow = {
  readonly externalId: string;
  readonly distinguishedName: string;
  readonly organizationalUnitPath: string;
  readonly displayName?: string;
  readonly parentExternalId?: string | null;
};

const normalizeDistinguishedName = (value: string): string => value.trim().toLowerCase();

const normalizePath = (value: string): string => {
  const trimmed = value.trim().replace(/\/+$/u, "");
  return trimmed.length === 0 ? "/" : trimmed;
};

export type MirrorLink = {
  /** Tree unit under observation. */
  readonly organizationalUnitId: string;
  /** `externalId` of the catalogue row that mirrors it. */
  readonly externalId: string;
};

export type MirrorInvariantOptions = {
  /**
   * Eksplicitne veze stablo ↔ katalog za jedinice koje test prati. Bez veze se
   * preimenovana jedinica i stari red kataloga ne mogu spojiti (DN se promijenio,
   * put takođe), pa bi drift prošao nezapaženo.
   */
  readonly links?: readonly MirrorLink[];
  /**
   * DN-ovi koje je poziv upravo obrisao. Nijedan red kataloga ne smije ih
   * pominjati — inače je mirror ostao iza stabla.
   */
  readonly deletedDistinguishedNames?: readonly string[];
};

/**
 * Vraća listu odstupanja (prazna lista = mirror prati stablo). Izvoji se zato što
 * testovi često žele `expect(drift).toEqual([])` sa čitljivim razlogom, a ne throw.
 */
export function findCatalogMirrorDrift(
  units: readonly MirrorUnit[],
  catalog: readonly MirrorCatalogRow[],
  options: MirrorInvariantOptions = {},
): string[] {
  const drift: string[] = [];
  const unitByDistinguishedName = new Map(
    units.map((unit) => [normalizeDistinguishedName(unit.distinguishedName), unit]),
  );
  const deleted = new Set(
    (options.deletedDistinguishedNames ?? []).map((value) => normalizeDistinguishedName(value)),
  );

  const catalogByDistinguishedName = new Map<string, MirrorCatalogRow[]>();
  for (const row of catalog) {
    const key = normalizeDistinguishedName(row.distinguishedName);
    const rows = catalogByDistinguishedName.get(key) ?? [];
    rows.push(row);
    catalogByDistinguishedName.set(key, rows);

    if (deleted.has(key)) {
      drift.push(
        `red kataloga ${row.externalId} i dalje pokazuje na obrisani DN ${row.distinguishedName}`,
      );
    }
  }

  for (const [key, rows] of catalogByDistinguishedName) {
    if (rows.length > 1) {
      drift.push(
        `više redova kataloga (${rows.map((row) => row.externalId).join(", ")}) deli DN ${key}`,
      );
      continue;
    }
    const row = rows[0]!;
    const unit = unitByDistinguishedName.get(key);
    if (unit === undefined) {
      // Ručno unesen katalog red bez stabla je legitiman (manual-only katalog),
      // ali samo dok ga neki poziv nije trebao materijalizovati.
      continue;
    }
    if (normalizePath(row.organizationalUnitPath) !== normalizePath(unit.ouPath)) {
      drift.push(
        `red kataloga ${row.externalId} ima put ${row.organizationalUnitPath}, a stablo ${unit.ouPath}`,
      );
    }
  }

  // Red kataloga koji sjedi na putu neke jedinice, ali sa drugim DN-om, znači da
  // je jedan od dva zapisa ostao u starom namespace-u (W2.36c).
  const unitByPath = new Map(units.map((unit) => [normalizePath(unit.ouPath), unit]));
  for (const row of catalog) {
    const unit = unitByPath.get(normalizePath(row.organizationalUnitPath));
    if (
      unit !== undefined &&
      normalizeDistinguishedName(row.distinguishedName) !==
        normalizeDistinguishedName(unit.distinguishedName)
    ) {
      drift.push(
        `red kataloga ${row.externalId} na putu ${row.organizationalUnitPath} ima DN ` +
          `${row.distinguishedName}, a stablo ${unit.distinguishedName}`,
      );
    }
  }

  // Eksplicitne veze: nakon preimenovanja se stari red i nova jedinica vide samo
  // preko `externalId`-a, pa se ovdje tvrdi da su DN i put poravnati (ili da red
  // više ne postoji kada je jedinica obrisana).
  for (const link of options.links ?? []) {
    const unit = units.find((candidate) => candidate.id === link.organizationalUnitId);
    const row = catalog.find((candidate) => candidate.externalId === link.externalId);
    if (unit === undefined) {
      if (row !== undefined) {
        drift.push(
          `red kataloga ${link.externalId} postoji, a jedinica ${link.organizationalUnitId} ne`,
        );
      }
      continue;
    }
    if (row === undefined) {
      drift.push(`red kataloga ${link.externalId} nedostaje za jedinicu ${unit.id}`);
      continue;
    }
    if (
      normalizeDistinguishedName(row.distinguishedName) !==
        normalizeDistinguishedName(unit.distinguishedName) ||
      normalizePath(row.organizationalUnitPath) !== normalizePath(unit.ouPath)
    ) {
      drift.push(
        `red kataloga ${link.externalId} (${row.distinguishedName} / ${row.organizationalUnitPath}) ` +
          `nije poravnat sa jedinicom ${unit.id} (${unit.distinguishedName} / ${unit.ouPath})`,
      );
    }
  }

  // Obrnuti smjer: dva reda kataloga na istom putu znače da je jedan od njih
  // ostao na starom imenu nakon preimenovanja.
  const catalogByPath = new Map<string, MirrorCatalogRow[]>();
  for (const row of catalog) {
    const key = normalizePath(row.organizationalUnitPath);
    const rows = catalogByPath.get(key) ?? [];
    rows.push(row);
    catalogByPath.set(key, rows);
  }
  for (const [path, rows] of catalogByPath) {
    if (rows.length > 1) {
      drift.push(
        `više redova kataloga (${rows.map((row) => row.externalId).join(", ")}) deli put ${path}`,
      );
    }
  }

  return drift;
}

export function assertCatalogMirrorMatchesTree(
  units: readonly MirrorUnit[],
  catalog: readonly MirrorCatalogRow[],
  options: MirrorInvariantOptions = {},
): void {
  const drift = findCatalogMirrorDrift(units, catalog, options);
  if (drift.length > 0) {
    throw new Error(`CATALOG_MIRROR_DRIFT:\n- ${drift.join("\n- ")}`);
  }
}
