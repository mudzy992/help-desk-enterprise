import type { PrismaService } from '../../common/prisma/prisma.service';

/**
 * W2.40 (`BA-groups-05`): gašenje oznake je read-count-write.
 *
 * Dvije istovremene izmjene iste grupe (jedna gasi `isProblemGroup`, druga
 * `isCabGroup`) ili gašenje oznake dok druga izmjena mijenja `isFallback` ne
 * smiju obje pročitati „grupa još ima drugu grupu iste oznake“ i onda je obje
 * ugasiti — tada nema nijedne. Lock je zato per grupa, uzet **unutar**
 * transakcije (`pg_advisory_xact_lock` ga pušta na commit ili rollback), pa
 * neuspješan zahtjev ne može zaglaviti grupu.
 *
 * Redoslijed lockova u `updateGroup` je uvijek isti: prvo ovaj (grupa), pa
 * `withGroupFallbackLock` (organizaciona jedinica). Nijedan drugi put ne uzima
 * oba, pa nema kružnog čekanja.
 *
 * Napomena o ostatku: putevi koji **stvaraju** problem ili promjenu (i time
 * postavljaju referencu na grupu) ovaj lock ne uzimaju; oni sami provjeravaju
 * oznaku pri upisu, pa je preostali prozor između te provjere i ovog gašenja
 * uski, ali nije nula. Zatvaranje tog prozora je isti posao kao `BA-groups-07`
 * (TOCTOU kod brisanja) i nije dio ovog paketa — ovdje se tvrdi da **gašenje
 * oznake** ne može proći pored već postojećih referenci.
 */
export async function withGroupFlagLock<T>(
  client: PrismaService,
  groupId: string,
  operation: () => Promise<T>,
): Promise<T> {
  await client.$executeRaw`SELECT pg_advisory_xact_lock(hashtext(${flagLockKey(groupId)}))`;
  return operation();
}

/** Stabilan ključ, izvezen za testove i za operatera koji gleda `pg_locks`. */
export function flagLockKey(groupId: string): string {
  return `group-flag:${groupId}`;
}
