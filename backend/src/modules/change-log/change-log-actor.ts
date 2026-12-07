import {
  changeLogActorErasedLabel,
  changeLogActorTypes,
} from './change-log.constants';

/*
  W3.73 (`BA-clog-09`): a row says who acted, and that answer does age.

  `ChangeLog.actorUserId` was a foreign key with `onDelete: SetNull` and the read
  path joined the live `User` row. Both halves of that are wrong in opposite
  directions:

    - **rename** — the join made old rows show the *current* name, so renaming an
      account rewrote what history appeared to say;
    - **delete** — `SetNull` cleared the only trace, so history kept by an account
      became "nobody", indistinguishable from a system action.

  The snapshot below is taken once, inside the transaction that performs the
  mutation, and never re-read from `User` afterwards. `actorSubject` is a copy of
  the id rather than a reference, so no cascade can clear it; `actorLabel` is the
  name at that moment, frozen. An erasure may replace the label with a marker —
  the person's name is personal data, the fact that one actor produced several
  rows is accountability — but it never touches the subject.
*/

export type ChangeLogActorSnapshot = {
  readonly actorType: (typeof changeLogActorTypes)[keyof typeof changeLogActorTypes];
  readonly actorSubject: string | null;
  readonly actorLabel: string | null;
};

export type ChangeLogActorSnapshotClient = {
  readonly user?: {
    findUnique: (args: {
      readonly where: { readonly id: string };
      readonly select: { readonly displayName: true };
    }) => Promise<{ readonly displayName: string } | null>;
  };
};

/** The snapshot for an actor id whose name we already have. */
export function changeLogActorSnapshot(
  actorUserId: string | null,
  displayName: string | null,
): ChangeLogActorSnapshot {
  if (actorUserId === null) {
    return {
      actorType: changeLogActorTypes.system,
      actorSubject: null,
      actorLabel: null,
    };
  }
  return {
    actorType: changeLogActorTypes.user,
    actorSubject: actorUserId,
    actorLabel: displayName,
  };
}

/**
 * Reads the actor's name once, at write time, inside the caller's transaction.
 *
 * A missing delegate is not an error: several in-memory doubles model only the
 * three operations a chain link needs, and `actorLabel: null` is a state the
 * column already has to represent (the account can be deleted between a
 * mutation being prepared and the row being written). It does not invent a name
 * in either case.
 */
export async function readChangeLogActorSnapshot(
  client: ChangeLogActorSnapshotClient,
  actorUserId: string | null,
): Promise<ChangeLogActorSnapshot> {
  if (actorUserId === null) {
    return changeLogActorSnapshot(null, null);
  }
  const lookup = client.user?.findUnique;
  if (typeof lookup !== 'function') {
    return changeLogActorSnapshot(actorUserId, null);
  }
  const actor = await lookup.call(client.user, {
    where: { id: actorUserId },
    select: { displayName: true },
  });
  return changeLogActorSnapshot(actorUserId, actor?.displayName ?? null);
}

export type ChangeLogActorDescription = {
  /** `unknown` = the row predates the snapshot; the read path does not guess. */
  readonly type: 'system' | 'user' | 'unknown';
  /** Stable id: the snapshot when there is one, the live FK otherwise. */
  readonly subject: string | null;
  /** Name at write time, a marker after an erasure, or the live name for old rows. */
  readonly label: string | null;
  /** The account is gone but the row still names who it was. */
  readonly deleted: boolean;
  /** The label was replaced by an erasure; the subject still answers "same actor". */
  readonly erased: boolean;
};

/**
 * Turns the stored columns into what a reader may say.
 *
 * The `legacy` case deliberately keeps the old behaviour (live display name) for
 * rows written before the snapshot: showing `null` there would hide an actor we
 * can still resolve, and claiming a name we did not capture would be a lie. It
 * is reported as `type: 'unknown'` so a caller that cares can say so.
 */
export function describeChangeLogActor(input: {
  readonly actorUserId: string | null;
  readonly actorType: string | null;
  readonly actorSubject: string | null;
  readonly actorLabel: string | null;
  readonly liveDisplayName: string | null;
}): ChangeLogActorDescription {
  const subject = input.actorSubject ?? input.actorUserId;
  if (input.actorType === changeLogActorTypes.system) {
    return { type: 'system', subject: null, label: null, deleted: false, erased: false };
  }
  if (input.actorType === changeLogActorTypes.user) {
    return {
      type: 'user',
      subject,
      label: input.actorLabel,
      // The FK is the live link; when it is gone the account is gone, and the
      // snapshot is the only thing still answering the question.
      deleted: input.actorUserId === null && input.actorSubject !== null,
      erased: input.actorLabel === changeLogActorErasedLabel,
    };
  }
  return {
    type: 'unknown',
    subject,
    label: input.actorLabel ?? input.liveDisplayName,
    deleted: false,
    erased: false,
  };
}
