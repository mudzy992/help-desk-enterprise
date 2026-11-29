import { NotFoundException } from '@nestjs/common';
import { mapTicketError } from './map-ticket-error';
import { TicketsError } from './tickets.error';
import {
  isTicketHandlerGroupReferenceError,
  translateTicketGroupReferenceError,
} from './ticket-group-reference-error';

const p2003 = (fieldName: string) =>
  Object.assign(new Error('Foreign key constraint violated'), {
    code: 'P2003',
    meta: { modelName: 'Ticket', field_name: fieldName },
  });

/**
 * W2.42 (`BA-groups-07`): when a group is deleted while an assignment is starting,
 * PostgreSQL refuses the child insert with P2003 on `assignedGroupId`. On its own
 * that reached the client as 409 `RESOURCE_IN_USE` — the wording of a *delete*
 * failure in the middle of a ticket create. Only that one constraint is translated.
 */
describe('ticket handler-group reference error (W2.42)', () => {
  it('recognises the assignedGroupId foreign key and nothing else', () => {
    expect(isTicketHandlerGroupReferenceError(p2003('Ticket_assignedGroupId_fkey (index)'))).toBe(
      true,
    );
    expect(isTicketHandlerGroupReferenceError(p2003('Ticket_requesterId_fkey (index)'))).toBe(false);
    expect(isTicketHandlerGroupReferenceError({ code: 'P2002' })).toBe(false);
    expect(isTicketHandlerGroupReferenceError(new Error('boom'))).toBe(false);
    expect(isTicketHandlerGroupReferenceError(null)).toBe(false);
  });

  it('translates it to a missing handler group, not to a delete conflict', () => {
    expect(
      translateTicketGroupReferenceError(p2003('Ticket_assignedGroupId_fkey (index)'))?.code,
    ).toBe('HANDLER_GROUP_NOT_FOUND');
    expect(translateTicketGroupReferenceError(p2003('Ticket_requesterId_fkey (index)'))).toBeNull();
  });

  it('maps the refusal to 404 HANDLER_GROUP_NOT_FOUND through the ticket boundary', () => {
    const mapped = mapTicketError(p2003('Ticket_assignedGroupId_fkey (index)'));
    expect(mapped).toBeInstanceOf(NotFoundException);
    expect(mapped.getResponse()).toMatchObject({ code: 'HANDLER_GROUP_NOT_FOUND' });
  });

  it('rethrows any other foreign key violation rather than disguising it', () => {
    const other = p2003('Ticket_requesterId_fkey (index)');
    expect(() => mapTicketError(other)).toThrow(other);
  });

  it('leaves existing ticket codes untouched', () => {
    const mapped = mapTicketError(new TicketsError('HANDLER_GROUP_NOT_FOUND'));
    expect(mapped).toBeInstanceOf(NotFoundException);
    expect(mapped.getResponse()).toMatchObject({ code: 'HANDLER_GROUP_NOT_FOUND' });
  });
});
