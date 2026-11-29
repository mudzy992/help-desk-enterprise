import {
  assertCatalogMirrorMatchesTree,
  findCatalogMirrorDrift,
  type MirrorCatalogRow,
  type MirrorUnit,
} from './catalog-mirror-invariant';

/**
 * W2.37d: the invariant itself. A helper used by three lifecycle specs must be
 * proven to *catch* the three defects it was written for, otherwise it is just
 * another assertion that always passes.
 */
describe('catalog mirror invariant', () => {
  const unit = (overrides: Partial<MirrorUnit> = {}): MirrorUnit => ({
    id: 'ou-1',
    name: 'Ogranak',
    distinguishedName: 'OU=Ogranak,DC=local',
    ouPath: '/Ogranak',
    ...overrides,
  });

  const row = (overrides: Partial<MirrorCatalogRow> = {}): MirrorCatalogRow => ({
    externalId: 'hash-ogranak',
    displayName: 'Ogranak',
    distinguishedName: 'OU=Ogranak,DC=local',
    organizationalUnitPath: '/Ogranak',
    parentExternalId: null,
    ...overrides,
  });

  it('accepts a mirror that follows the tree', () => {
    expect(findCatalogMirrorDrift([unit()], [row()])).toEqual([]);
  });

  it('accepts a manual-only catalogue row that has no tree unit', () => {
    expect(
      findCatalogMirrorDrift([], [row({ distinguishedName: 'OU=Ru\u010dno,DC=local' })]),
    ).toEqual([]);
  });

  it('catches a stale path after a rename (W2.37c)', () => {
    const drift = findCatalogMirrorDrift(
      [unit({ name: 'Prodaja', distinguishedName: 'OU=Prodaja,DC=local', ouPath: '/Prodaja' })],
      [row()],
      { links: [{ organizationalUnitId: 'ou-1', externalId: 'hash-ogranak' }] },
    );
    expect(drift).toHaveLength(1);
    expect(drift[0]).toContain('/Ogranak');
    expect(drift[0]).toContain('/Prodaja');
  });

  it('catches a catalogue row that survived the unit delete (W2.37b)', () => {
    const drift = findCatalogMirrorDrift([], [row()], {
      deletedDistinguishedNames: ['OU=Ogranak,DC=local'],
    });
    expect(drift).toHaveLength(1);
    expect(drift[0]).toContain('obrisani DN');
  });

  it('catches a DN outside the tree namespace (W2.36c)', () => {
    const drift = findCatalogMirrorDrift(
      [unit({ distinguishedName: 'OU=Ogranak,DC=local' })],
      [row({ distinguishedName: 'OU=Ogranak,DC=example,DC=com' })],
    );
    expect(drift).toHaveLength(1);
    expect(drift[0]).toContain('DC=example,DC=com');
    expect(drift[0]).toContain('DC=local');
  });

  it('catches duplicate rows on the same path (adopt wrote twice)', () => {
    const drift = findCatalogMirrorDrift(
      [unit()],
      [row(), row({ externalId: 'hash-other' })],
    );
    expect(drift.some((entry) => entry.includes('deli put'))).toBe(true);
  });

  it('throws with a readable list when the mirror drifted', () => {
    expect(() =>
      assertCatalogMirrorMatchesTree(
        [unit({ distinguishedName: 'OU=Prodaja', ouPath: '/Prodaja' })],
        [row()],
        { links: [{ organizationalUnitId: 'ou-1', externalId: 'hash-ogranak' }] },
      ),
    ).toThrow(/CATALOG_MIRROR_DRIFT/);
  });
});
