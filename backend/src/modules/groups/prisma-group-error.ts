import { GroupsError } from './groups.error';

/**
 * W2.41 (`BA-groups-06`) — Prisma konflikt kao domenski odgovor.
 *
 * Tri mjesta u ovom modulu rade **read-before-write**:
 *
 *  - `generateGroupKey` traži slobodan `key` pa ga upiše (`Group_key_key`),
 *  - `addGroupMember` provjeri postoji li članstvo pa ga upiše
 *    (`GroupMember_groupId_userId_key`),
 *  - `removeGroupMember` / `updateGroup` / `deleteGroup` pročitaju red pa ga
 *    mijenjaju (P2025 kad ga je neko drugi u međuvremenu obrisao).
 *
 * Baza je jedini pravi sudija tih trka, ali njena greška je bila **nepoznata**
 * `mapGroupsError`-u, pa je drugi od dva istovremena zahtjeva dobijao 500 umjesto
 * domenskog 409. Klijent tada ne zna ni da li je operacija uspjela, ni da li
 * ponovni pokušaj treba novi key.
 *
 * Pravilo: mapira se **konkretan** indeks, ne „svaki P2002“. Nepoznat unique
 * konflikt ostaje neobrađen (500), jer bi generičko mapiranje pretvorilo pravu
 * grešku programiranja u lažni „već postoji“ — isti razlog zbog kojeg `W2.37b`
 * nije dozvolio da svaki 403 postane „nemate dozvolu“.
 */
export const groupKeyIndex = 'Group_key_key';
export const groupMemberUniqueIndex = 'GroupMember_groupId_userId_key';
export const groupFallbackIndex = 'Group_fallback_per_organizational_unit_key';

type PrismaErrorShape = {
  readonly code?: unknown;
  readonly constraint?: unknown;
  readonly message?: unknown;
  readonly meta?: unknown;
};

function asShape(error: unknown): PrismaErrorShape | null {
  return typeof error === 'object' && error !== null ? (error as PrismaErrorShape) : null;
}

function metaOf(shape: PrismaErrorShape): { readonly target?: unknown; readonly modelName?: unknown } {
  return typeof shape.meta === 'object' && shape.meta !== null
    ? (shape.meta as { readonly target?: unknown; readonly modelName?: unknown })
    : {};
}

/**
 * Prisma pg adapter prijavljuje indeks na tri načina: kao `target` polja, kao
 * `constraint` ime i u poruci („Unique constraint failed on the constraint:
 * `…`“). Sva tri se normalizuju u jedan tekst, malim slovima.
 */
function detailsOf(shape: PrismaErrorShape): string {
  const target = metaOf(shape).target;
  const targetText = Array.isArray(target) ? target.map(String).join('.') : String(target ?? '');
  return [targetText, shape.constraint, shape.message]
    .filter((value): value is string => typeof value === 'string')
    .join(' ')
    .toLowerCase();
}

function isUniqueViolation(shape: PrismaErrorShape): boolean {
  // `23505` je native Postgres kod koji adapter može propustiti nepromijenjen.
  return shape.code === 'P2002' || shape.code === '23505';
}

/** `Group_key_key` — dvije grupe sa istim slugom u istoj milisekundi. */
export function isGroupKeyConflict(error: unknown): boolean {
  const shape = asShape(error);
  if (shape === null || !isUniqueViolation(shape)) return false;
  const details = detailsOf(shape);
  const target = metaOf(shape).target;
  const targetText = Array.isArray(target) ? target.map(String).join('.') : String(target ?? '');
  if (details.includes(groupKeyIndex.toLowerCase())) return true;
  // Polja, ne ime indeksa: samo `key` (a ne `groupId.userId`, koji takođe sadrži
  // riječ „key“ u imenu indeksa).
  return targetText.toLowerCase() === 'key' || /\(`key`\)/.test(String(shape.message ?? '').toLowerCase());
}

/** `GroupMember_groupId_userId_key` — isti par dodat dva puta. */
export function isGroupMemberConflict(error: unknown): boolean {
  const shape = asShape(error);
  if (shape === null || !isUniqueViolation(shape)) return false;
  const details = detailsOf(shape);
  if (details.includes(groupMemberUniqueIndex.toLowerCase())) return true;
  return details.includes('groupid') && details.includes('userid');
}

/** `Group_fallback_per_organizational_unit_key` — drugi fallback u istoj OJ. */
export function isGroupFallbackConflict(error: unknown): boolean {
  const shape = asShape(error);
  if (shape === null || !isUniqueViolation(shape)) return false;
  return detailsOf(shape).includes(groupFallbackIndex.toLowerCase());
}

/**
 * Prevodi tačno poznate konflikte; sve ostalo vraća `null` da ostane neobrađeno.
 *
 * P2025 („record required but not found“) se mapira po **modelu**: brisanje
 * članstva koje je neko drugi već obrisao je `MEMBER_NOT_FOUND` (404), a grupa
 * koja je nestala između čitanja i upisa je `NOT_FOUND` (404). Nepoznat model se
 * ne prevodi.
 */
export function translateGroupPrismaError(error: unknown): GroupsError | null {
  const shape = asShape(error);
  if (shape === null) return null;

  if (isGroupMemberConflict(shape)) {
    return new GroupsError('MEMBER_ALREADY_EXISTS');
  }
  if (isGroupFallbackConflict(shape)) {
    return new GroupsError('FALLBACK_CONFLICT');
  }
  if (isGroupKeyConflict(shape)) {
    return new GroupsError('DUPLICATE_KEY');
  }
  if (shape.code === 'P2025') {
    const modelName = metaOf(shape).modelName;
    if (modelName === 'GroupMember') return new GroupsError('MEMBER_NOT_FOUND');
    if (modelName === 'Group') return new GroupsError('NOT_FOUND');
  }
  return null;
}
