import {
  changeLogActorSnapshot,
  describeChangeLogActor,
  readChangeLogActorSnapshot,
} from './change-log-actor';
import { changeLogActorErasedLabel } from './change-log.constants';

/*
  W3.73 (`BA-clog-09`): who acted — captured, not looked up.

  `actorUserId` alone was both too strong and too weak: the join made a rename
  rewrite history, and `onDelete: SetNull` made a deleted account into "nobody".
  These tests pin the three states a reader must be able to tell apart — a system
  action, a user whose name we captured, and a row older than the snapshot — plus
  the two things an erasure may and may not do to them.
*/

describe('change log actor snapshot (W3.73)', () => {
  it('captures a system action as a system row', () => {
    expect(changeLogActorSnapshot(null, null)).toEqual({
      actorType: 'system',
      actorSubject: null,
      actorLabel: null,
    });
  });

  it('captures a user with the id and the name of this moment', () => {
    expect(changeLogActorSnapshot('user-1', 'Amra Hodžić')).toEqual({
      actorType: 'user',
      actorSubject: 'user-1',
      actorLabel: 'Amra Hodžić',
    });
  });

  it('reads the account once, inside the caller transaction', async () => {
    const lookups: unknown[] = [];
    const snapshot = await readChangeLogActorSnapshot(
      {
        user: {
          findUnique: async (args) => {
            lookups.push(args);
            return { displayName: 'Amra Hodžić' };
          },
        },
      },
      'user-1',
    );

    expect(lookups).toEqual([{ where: { id: 'user-1' }, select: { displayName: true } }]);
    expect(snapshot).toEqual({
      actorType: 'user',
      actorSubject: 'user-1',
      actorLabel: 'Amra Hodžić',
    });
  });

  it('does not ask the database about a system action', async () => {
    const findUnique = jest.fn();

    const snapshot = await readChangeLogActorSnapshot({ user: { findUnique } }, null);

    expect(findUnique).not.toHaveBeenCalled();
    expect(snapshot.actorType).toBe('system');
  });

  it('keeps the subject and records no name when the account is gone', async () => {
    const snapshot = await readChangeLogActorSnapshot(
      { user: { findUnique: async () => null } },
      'user-1',
    );

    // The row still says who acted; it does not claim a name it could not read.
    expect(snapshot).toEqual({
      actorType: 'user',
      actorSubject: 'user-1',
      actorLabel: null,
    });
  });

  it('does not fail when a double has no user delegate', async () => {
    expect(await readChangeLogActorSnapshot({}, 'user-1')).toEqual({
      actorType: 'user',
      actorSubject: 'user-1',
      actorLabel: null,
    });
  });

  describe('reading a stored row', () => {
    it('says "system" only when the row says so', () => {
      expect(
        describeChangeLogActor({
          actorUserId: null,
          actorType: 'system',
          actorSubject: null,
          actorLabel: null,
          liveDisplayName: null,
        }),
      ).toEqual({ type: 'system', subject: null, label: null, deleted: false, erased: false });
    });

    it('prefers the captured name over the live one', () => {
      const actor = describeChangeLogActor({
        actorUserId: 'user-1',
        actorType: 'user',
        actorSubject: 'user-1',
        actorLabel: 'Amra Hodžić',
        liveDisplayName: 'Amra H. (novo ime)',
      });

      expect(actor).toMatchObject({ type: 'user', label: 'Amra Hodžić', deleted: false });
    });

    it('reports a deleted account as deleted but still named', () => {
      const actor = describeChangeLogActor({
        actorUserId: null,
        actorType: 'user',
        actorSubject: 'user-1',
        actorLabel: 'Amra Hodžić',
        liveDisplayName: null,
      });

      expect(actor).toEqual({
        type: 'user',
        subject: 'user-1',
        label: 'Amra Hodžić',
        deleted: true,
        erased: false,
      });
    });

    it('reports an erased label without losing the subject', () => {
      const actor = describeChangeLogActor({
        actorUserId: 'user-1',
        actorType: 'user',
        actorSubject: 'user-1',
        actorLabel: changeLogActorErasedLabel,
        liveDisplayName: 'Amra Hodžić',
      });

      expect(actor).toMatchObject({
        type: 'user',
        subject: 'user-1',
        label: changeLogActorErasedLabel,
        erased: true,
      });
    });

    it('does not guess for a row that predates the snapshot', () => {
      const actor = describeChangeLogActor({
        actorUserId: 'user-1',
        actorType: null,
        actorSubject: null,
        actorLabel: null,
        liveDisplayName: 'Amra Hodžić',
      });

      // The live name is all that exists; saying `user` would claim a capture that
      // never happened, and saying `null` would hide an actor we can still resolve.
      expect(actor).toEqual({
        type: 'unknown',
        subject: 'user-1',
        label: 'Amra Hodžić',
        deleted: false,
        erased: false,
      });
    });

    it('does not call a pre-snapshot row with no actor "deleted"', () => {
      const actor = describeChangeLogActor({
        actorUserId: null,
        actorType: null,
        actorSubject: null,
        actorLabel: null,
        liveDisplayName: null,
      });

      // System and deleted are indistinguishable here; `unknown` is the honest word.
      expect(actor).toMatchObject({ type: 'unknown', subject: null, deleted: false });
    });
  });
});
