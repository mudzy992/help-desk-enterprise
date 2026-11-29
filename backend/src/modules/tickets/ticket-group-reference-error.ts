import { TicketsError } from './tickets.error';

/**
 * W2.42 (`BA-groups-07`) — druga strana iste trke.
 *
 * Brisanje grupe zaključa njen red (`lock-group-for-delete.ts`), pa assignment koji
 * krene poslije njega **čeka** i, kad brisanje commit-uje, pada na FK provjeri
 * (`P2003`, `Ticket_assignedGroupId_fkey`). Bez prevoda bi to bio 409
 * `RESOURCE_IN_USE` — „resurs se još koristi i ne može se obrisati“ — rečenica koja
 * opisuje brisanje, a korisnik upravo kreira tiket.
 *
 * Zato se prevodi **samo** FK prekršaj na `assignedGroupId` i to u postojeći
 * `HANDLER_GROUP_NOT_FOUND` (404): grupa koju je klijent izabrao više ne postoji.
 * Svaki drugi P2003 ostaje nepreveden, da se prava greška ne maskira.
 */
export function isTicketHandlerGroupReferenceError(error: unknown): boolean {
  if (typeof error !== 'object' || error === null) return false;
  const shape = error as { readonly code?: unknown; readonly meta?: unknown; readonly message?: unknown };
  if (shape.code !== 'P2003') return false;
  const meta =
    typeof shape.meta === 'object' && shape.meta !== null
      ? (shape.meta as { readonly field_name?: unknown; readonly modelName?: unknown })
      : {};
  const details = [
    typeof meta.field_name === 'string' ? meta.field_name : '',
    typeof meta.modelName === 'string' ? meta.modelName : '',
    typeof shape.message === 'string' ? shape.message : '',
  ]
    .join(' ')
    .toLowerCase();
  return details.includes('assignedgroupid');
}

/** `null` znači „nije naša greška“ — pozivalac je propušta dalje nepromijenjenu. */
export function translateTicketGroupReferenceError(error: unknown): TicketsError | null {
  return isTicketHandlerGroupReferenceError(error)
    ? new TicketsError('HANDLER_GROUP_NOT_FOUND')
    : null;
}
