import { buildChangeLogDiff } from './build-change-log-diff';
import {
  changeLogActions,
  changeLogEntityTypes,
  changeLogErrorCodes,
} from './change-log.constants';
import { recordChangeLog } from './record-change-log';
import { asChangeLogTransaction } from './change-log-transaction';

/*
  W3.19 (`BA-clog-03`) at the choke point: the row is validated before it is
  written, so nothing reaches the table that a reader would have to defend
  against — and a refused row writes nothing at all.
*/
describe('recordChangeLog refuses contradictory rows (W3.19)', () => {
  const createClient = () => {
    const created: Record<string, unknown>[] = [];
    const client = {
      /* W3.72 (`BA-clog-08`): the recorder reads the chain head and takes the
         transaction-scoped lock before it writes. This double keeps no chain, so
         every row links to the genesis digest — these tests assert what was written,
         and the chain itself is proven by its own spec and against PostgreSQL. */
      $executeRaw: async () => 0,
      changeLog: {
        findFirst: async () => null,
        create: (args: { data: Record<string, unknown> }) => {
          created.push(args.data);
          return Promise.resolve({});
        },
      },
    };
    return { created, client };
  };

  const diff = (overrides: Record<string, unknown> = {}) => ({
    ...buildChangeLogDiff({
      action: changeLogActions.update,
      resourceType: changeLogEntityTypes.setting,
      resourceId: 'private.auth.mode',
      before: { value: 'local' },
      after: { value: 'entra_ad' },
    }),
    ...overrides,
  });

  const base = {
    entityType: changeLogEntityTypes.setting,
    entityId: 'private.auth.mode',
    reason: 'Switch provider',
    actorUserId: 'admin-1',
  };

  it('writes nothing when the row describes another resource', async () => {
    const { created, client } = createClient();
    await expect(
      recordChangeLog(
        asChangeLogTransaction(client),
        {
          ...base,
          entityId: 'private.auth.other',
          diff: diff(),
        } as never,
      ),
    ).rejects.toMatchObject({ code: changeLogErrorCodes.resourceMismatch });
    expect(created).toEqual([]);
  });

  it('writes nothing when the reason is blank', async () => {
    const { created, client } = createClient();
    await expect(
      recordChangeLog(
        asChangeLogTransaction(client),
        { ...base, reason: '  ', diff: diff() } as never,
      ),
    ).rejects.toMatchObject({ code: changeLogErrorCodes.reasonRequired });
    expect(created).toEqual([]);
  });

  it('writes nothing when the action contradicts the snapshots', async () => {
    const { created, client } = createClient();
    await expect(
      recordChangeLog(
        asChangeLogTransaction(client),
        {
          ...base,
          diff: buildChangeLogDiff({
            action: changeLogActions.create,
            resourceType: changeLogEntityTypes.setting,
            resourceId: 'private.auth.mode',
            before: {},
            after: {},
          }),
        } as never,
      ),
    ).rejects.toMatchObject({ code: changeLogErrorCodes.diffContradictsAction });
    expect(created).toEqual([]);
  });

  it('writes the normalised reason when the row is consistent', async () => {
    const { created, client } = createClient();
    await recordChangeLog(asChangeLogTransaction(client), {
      ...base,
      reason: '  Switch provider  ',
      diff: diff(),
    } as never);
    expect(created).toHaveLength(1);
    expect(created[0]).toMatchObject({
      entityType: changeLogEntityTypes.setting,
      entityId: 'private.auth.mode',
      reason: 'Switch provider',
      actorUserId: 'admin-1',
    });
  });
});
