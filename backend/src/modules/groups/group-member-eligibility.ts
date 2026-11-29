/**
 * W2.39 (`BA-groups-04`) — ko smije dobiti članstvo u grupi.
 *
 * `addMember` je do sada učitavao samo `user.id`. Nalaz je zato tačan: grupa je
 * izvor **dozvola**, pa je dodavanje neaktivnog, direktorijski deaktiviranog ili
 * anonimizovanog računa u grupu bilo *latentni grant* — red u `group_member` stoji,
 * a u trenutku reaktivacije (koju radi direktorijska sinhronizacija, bez ijedne
 * nove membership odluke) prava se pojave sama.
 *
 * Odluka je **odbijanje**, ne „suspendovano članstvo“: suspendovano članstvo bi
 * zahtijevalo novo stanje u `group_member`, migraciju i reviziju svih čitača
 * članstva (autorizacija, obavještenja, KB scope, CAB eligibility). Odbijanje ne
 * mijenja šemu i daje isti ishod bez skrivenog stanja: nema reda, nema granta, a
 * reaktivacija ne „otključava“ ništa jer nema šta da se otključa. Operater koji
 * želi članstvo poslije reaktivacije moraće ga ponovo dodati — to je i acceptance
 * kriterij nalaza („reaktivacija sama ne aktivira ranije odbijen grant“).
 *
 * Provjera se izvršava **dva puta**: prije transakcije (da korisnik dobije jasnu
 * 409 poruku bez ijednog upisa) i **unutar** transakcije, na redu koji je upravo
 * zaključan `UPDATE`-om `authzVersion`-a. Drugi put je ono što zatvara TOCTOU:
 * deaktivacija i dodavanje u grupu diraju isti `User` red, pa ih PostgreSQL
 * serijalizuje — ako je korisnik deaktiviran između čitanja i upisa, transakcija
 * se poništava i članstvo ne postoji.
 */

export type GroupMemberEligibilityRow = {
  readonly isActive: boolean;
  readonly anonymizedAt: Date | null;
  readonly directoryDeactivatedAt: Date | null;
};

export type GroupMemberIneligibilityReason = 'anonymized' | 'directory_deactivated' | 'inactive';

/**
 * Vraća razlog zbog kojeg račun ne može dobiti članstvo, ili `null` ako može.
 *
 * Anonimizacija je nepovratna pa ima prednost; direktorijska deaktivacija je
 * specifičnija od ručne i zato ide prije nje (operater tako vidi tačan uzrok).
 */
export function groupMemberIneligibilityReason(
  row: GroupMemberEligibilityRow,
): GroupMemberIneligibilityReason | null {
  if (row.anonymizedAt !== null && row.anonymizedAt !== undefined) {
    return 'anonymized';
  }
  if (row.directoryDeactivatedAt !== null && row.directoryDeactivatedAt !== undefined) {
    return 'directory_deactivated';
  }
  if (row.isActive !== true) {
    return 'inactive';
  }
  return null;
}

/**
 * Fail-closed: red bez eksplicitnog `isActive: true` je nepodoban. Test-double koji
 * zaboravi lifecycle kolone zato pada, umjesto da tiho preskoči kapiju.
 */
export function isEligibleForGroupMembership(row: GroupMemberEligibilityRow): boolean {
  return groupMemberIneligibilityReason(row) === null;
}
