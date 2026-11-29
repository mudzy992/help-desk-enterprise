import type { PrismaService } from '../../common/prisma/prisma.service';
import { GroupsError } from './groups.error';

/**
 * W2.42 (`BA-groups-07`) — brisanje grupe mora zaključati red, ne samo prebrojati.
 *
 * `Ticket.assignedGroupId` je `onDelete: SetNull`. Zato je „nema aktivnih tiketa“
 * bilo read-before-write: brisanje pročita nulu, paralelna transakcija dodijeli
 * tiket grupi, brisanje prođe — i tiket tiho ostane bez grupe, uprkos zaštitnom
 * pravilu. Brojanje unutar transakcije to ne rješava, jer `count` ne zaključava
 * **buduće** assignmente.
 *
 * `SELECT … FOR UPDATE` na redu grupe rješava oba smjera, jer PostgreSQL pri
 * svakom upisu djeteta sa FK-om uzima `FOR KEY SHARE` na redu roditelja:
 *
 *  - assignment koji je već upisao tiket drži `KEY SHARE` do commit-a → brisanje
 *    **čeka**, a poslije ponovnog brojanja vidi tiket i odbija se;
 *  - assignment koji krene poslije našeg lock-a **čeka** nas → kad brisanje
 *    commit-uje, FK provjera padne i assignment se odbija.
 *
 * Nijedan ishod nije tihi `SetNull`. Isti obrazac već koristi `Asset`
 * (`assets.service.remove`: „the row lock serializes hard-delete against
 * concurrent FK-backed link creation; all business links fail closed“).
 *
 * Lock se uzima **poslije** `withGroupFallbackLock` (advisory lock po OJ) i prije
 * brojanja, da redoslijed lockova ostane isti kao u `updateGroup` (OJ → red) i da
 * dvije staze ne mogu jedna drugu zaglaviti.
 */
export async function lockGroupForDelete(
  client: Pick<PrismaService, '$queryRaw'>,
  groupId: string,
): Promise<void> {
  const rows = await client.$queryRaw<{ id: string }[]>`
    SELECT "id" FROM "Group" WHERE "id" = ${groupId} FOR UPDATE`;
  /*
    Red je nestao između prvog čitanja i lock-a (drugo brisanje). Odgovor je isti
    kao za nepostojeću grupu — 404 `NOT_FOUND`, nikad 500 iz `P2025`.
  */
  if (rows.length === 0) {
    throw new GroupsError('NOT_FOUND');
  }
}
