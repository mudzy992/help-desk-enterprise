import { changeLogListLimits } from '../../change-log/change-log.constants';
import { ticketChangeLogReasons } from '../tickets.constants';
import { TicketsError } from '../tickets.error';
import { loadAccessibleTicket } from '../load-accessible-ticket';
import { loadGroupRefs, loadPersonRefs } from './load-ticket-people';
import { loadTicketHistory, ticketHistoryLimits } from './load-ticket-history';

jest.mock('../load-accessible-ticket', () => ({ loadAccessibleTicket: jest.fn() }));
jest.mock('./load-ticket-people', () => ({
  loadPersonRefs: jest.fn(),
  loadGroupRefs: jest.fn(),
}));

/*
  W3.74 (`BA-clog-10`): the history panel used to read every row of the ticket —
  actor join and full JSON diff included — and filter afterwards. These tests pin
  what replaced it: one bounded page, the reason filter in SQL, and a response
  that says when older edits exist instead of presenting a window as the whole
  story.
*/

type Captured = {
  readonly where: Record<string, unknown>;
  readonly take: number;
  readonly orderBy: unknown;
};

function prismaDouble(rows: readonly Record<string, unknown>[], total: number) {
  const captured: Captured[] = [];
  return {
    captured,
    client: {
      changeLog: {
        count: async ({ where }: { where: Record<string, unknown> }) => total,
        findMany: async (args: Captured) => {
          captured.push(args);
          return rows;
        },
      },
    },
  };
}

const updateRow = (id: string, createdAt: string, overrides: Record<string, unknown> = {}) => ({
  id,
  entityType: 'ticket',
  entityId: 'ticket-1',
  reason: ticketChangeLogReasons.update,
  createdAt: new Date(createdAt),
  actorUserId: 'user-1',
  actorType: 'user',
  actorSubject: 'user-1',
  actorLabel: 'Amra Hodžić',
  actor: { displayName: 'Amra Hodžić' },
  diff: {
    action: 'update',
    resourceType: 'ticket',
    resourceId: 'ticket-1',
    before: null,
    after: null,
    changes: [{ op: 'replace', path: '/status', before: 'OPEN', after: 'IN_PROGRESS' }],
  },
  ...overrides,
});

const context = { actorUserId: 'agent-1' } as never;

describe('loadTicketHistory (W3.74)', () => {
  beforeEach(() => {
    jest.mocked(loadAccessibleTicket).mockResolvedValue({ access: { visibility: 'staff' } } as never);
    jest.mocked(loadPersonRefs).mockResolvedValue([]);
    jest.mocked(loadGroupRefs).mockResolvedValue([]);
  });

  it('reads one bounded page instead of the whole ticket', async () => {
    const { client, captured } = prismaDouble([updateRow('row-1', '2026-12-22T09:00:00.000Z')], 1);

    await loadTicketHistory(client as never, {} as never, 'ticket-1', context);

    expect(captured).toHaveLength(1);
    expect(captured[0].take).toBe(ticketHistoryLimits.maximumEntries + 1);
    expect(ticketHistoryLimits.maximumEntries).toBeLessThanOrEqual(changeLogListLimits.maximumTake);
  });

  it('filters by reason in SQL, so non-edit rows never leave the database', async () => {
    const { client, captured } = prismaDouble([], 0);

    await loadTicketHistory(client as never, {} as never, 'ticket-1', context);

    expect(JSON.stringify(captured[0].where)).toContain(ticketChangeLogReasons.update);
  });

  it('keeps the deterministic order the helper promises', async () => {
    const { client, captured } = prismaDouble([], 0);

    await loadTicketHistory(client as never, {} as never, 'ticket-1', context);

    expect(captured[0].orderBy).toEqual([{ createdAt: 'desc' }, { id: 'desc' }]);
  });

  it('returns the edits oldest to newest within the page, as the panel renders them', async () => {
    const { client } = prismaDouble(
      [
        updateRow('row-2', '2026-12-22T10:00:00.000Z'),
        updateRow('row-1', '2026-12-22T09:00:00.000Z'),
      ],
      2,
    );

    const history = await loadTicketHistory(client as never, {} as never, 'ticket-1', context);

    expect(history.items.map((entry) => entry.id)).toEqual(['row-1', 'row-2']);
    expect(history.truncated).toBe(false);
  });

  it('says the history is truncated instead of dropping the older edits silently', async () => {
    const { client } = prismaDouble([updateRow('row-1', '2026-12-22T09:00:00.000Z')], 4_000);

    const history = await loadTicketHistory(client as never, {} as never, 'ticket-1', context);

    expect(history.truncated).toBe(true);
  });

  it('names the actor captured at write time, not the live account', async () => {
    const { client } = prismaDouble(
      [updateRow('row-1', '2026-12-22T09:00:00.000Z', { actor: { displayName: 'Novo Ime' } })],
      1,
    );

    const history = await loadTicketHistory(client as never, {} as never, 'ticket-1', context);

    expect(history.items[0].actorName).toBe('Amra Hodžić');
  });

  /*
    W3.82 (`BA-clog-18`): the panel used to read a null name as "System", which
    conflated three different events. The response now carries the kind, so the
    three cases stay three cases all the way to the screen.
  */
  it('carries the three actor kinds instead of one nullable name', async () => {
    const { client } = prismaDouble(
      [
        updateRow('row-3', '2026-12-22T11:00:00.000Z', {
          reason: ticketChangeLogReasons.update,
          actorUserId: null,
          actorType: 'system',
          actorSubject: null,
          actorLabel: null,
          actor: null,
        }),
        updateRow('row-2', '2026-12-22T10:00:00.000Z', {
          actorUserId: null,
          actorType: 'user',
          actorSubject: 'user-9',
          actorLabel: 'Amra Hodžić',
          actor: null,
        }),
        updateRow('row-1', '2026-12-22T09:00:00.000Z', {
          actorUserId: 'user-7',
          actorType: null,
          actorSubject: null,
          actorLabel: null,
          actor: { displayName: 'Živi account' },
        }),
      ],
      3,
    );

    const history = await loadTicketHistory(client as never, {} as never, 'ticket-1', context);

    expect(
      history.items.map((entry) => ({
        id: entry.id,
        type: entry.actorType,
        deleted: entry.actorDeleted,
        erased: entry.actorLabelErased,
        subject: entry.actorSubject,
        name: entry.actorName,
      })),
    ).toEqual([
      // Older than the snapshot: the live name is shown, and the row admits it is legacy.
      {
        id: 'row-1',
        type: 'unknown',
        deleted: false,
        erased: false,
        subject: 'user-7',
        name: 'Živi account',
      },
      // The account is gone; the frozen name and the subject still answer who it was.
      {
        id: 'row-2',
        type: 'user',
        deleted: true,
        erased: false,
        subject: 'user-9',
        name: 'Amra Hodžić',
      },
      // A scheduler wrote it: no actor at all, and the row says so.
      { id: 'row-3', type: 'system', deleted: false, erased: false, subject: null, name: null },
    ]);
  });

  it('marks an erased name as erased without losing the subject', async () => {
    const { client } = prismaDouble(
      [
        updateRow('row-1', '2026-12-22T09:00:00.000Z', {
          actorUserId: null,
          actorType: 'user',
          actorSubject: 'user-9',
          actorLabel: '[erased]',
          actor: null,
        }),
      ],
      1,
    );

    const history = await loadTicketHistory(client as never, {} as never, 'ticket-1', context);

    expect(history.items[0]).toMatchObject({
      actorType: 'user',
      actorDeleted: true,
      actorLabelErased: true,
      actorSubject: 'user-9',
      actorName: '[erased]',
    });
  });

  it('still refuses a non-staff viewer before reading anything', async () => {
    jest.mocked(loadAccessibleTicket).mockResolvedValue({ access: { visibility: 'requester' } } as never);
    const { client, captured } = prismaDouble([], 0);

    await expect(
      loadTicketHistory(client as never, {} as never, 'ticket-1', context),
    ).rejects.toBeInstanceOf(TicketsError);
    expect(captured).toHaveLength(0);
  });

  it('leaves out rows whose diff carries no whitelisted field', async () => {
    const { client } = prismaDouble(
      [
        updateRow('row-2', '2026-12-22T10:00:00.000Z'),
        updateRow('row-1', '2026-12-22T09:00:00.000Z', {
          diff: { action: 'update', resourceType: 'ticket', resourceId: 'ticket-1', changes: [] },
        }),
      ],
      2,
    );

    const history = await loadTicketHistory(client as never, {} as never, 'ticket-1', context);

    expect(history.items.map((entry) => entry.id)).toEqual(['row-2']);
  });

  it('reads both the pointer paths of today and the dotted paths of older rows', async () => {
    // W3.70 (`BA-clog-06`) turned the stored path into a JSON Pointer; rows written
    // before it kept the dotted spelling, and the timeline must show both.
    const { client } = prismaDouble(
      [
        updateRow('row-2', '2026-12-22T10:00:00.000Z', {
          diff: {
            action: 'update',
            changes: [{ op: 'replace', path: '/priority', before: 'LOW', after: 'HIGH' }],
          },
        }),
        updateRow('row-1', '2026-12-22T09:00:00.000Z', {
          diff: {
            action: 'update',
            changes: [{ op: 'replace', path: 'status', before: 'OPEN', after: 'IN_PROGRESS' }],
          },
        }),
      ],
      2,
    );

    const history = await loadTicketHistory(client as never, {} as never, 'ticket-1', context);

    expect(history.items.map((entry) => [entry.id, entry.changes[0].field])).toEqual([
      ['row-1', 'status'],
      ['row-2', 'priority'],
    ]);
  });
});
