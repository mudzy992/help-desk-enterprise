import { changeLogActorTypes } from './change-log.constants';
import {
  withChangeLogMaintenance,
  type ChangeLogMaintenanceClient,
} from './enter-change-log-maintenance';

/*
  W3.73 (`BA-clog-09`): the last chance to keep an attribution.

  Rows written before the actor snapshot existed carry only `actorUserId`, a
  foreign key with `onDelete: SetNull`. Deleting the account therefore erased the
  only trace those rows had. This helper copies the id into the immutable
  `actorSubject` immediately before the account goes — it does not invent a name
  (the delivery W2.47 decided the delete path does not read names, and a label
  guessed at deletion time would be a claim about the day of the change that
  nobody can support), it preserves the identifier the row already contained.

  The copy runs inside a named maintenance session, because `ChangeLog` is
  append-only since W3.72 and the database refuses the statement otherwise. A row
  that already has a subject (written after W3.73) is left untouched: its snapshot
  is better than a copy made later.

  The client may be a transaction or a root service; in the latter case the helper
  opens one, because `set_config(..., true)` lives exactly as long as the
  transaction that called it and would be gone before the update ran.
*/

export type ChangeLogActorSubjectClient = ChangeLogMaintenanceClient & {
  readonly $transaction?: <T>(callback: (transaction: ChangeLogActorSubjectClient) => Promise<T>) => Promise<T>;
  readonly changeLog: {
    updateMany: (args: {
      readonly where: Record<string, unknown>;
      readonly data: Record<string, unknown>;
    }) => Promise<{ readonly count: number }>;
  };
};

export const changeLogActorSubjectMaintenanceReason =
  'user deletion: change log actor subject';

export async function preserveChangeLogActorSubject(
  client: ChangeLogActorSubjectClient,
  actorUserId: string | null,
  reason = changeLogActorSubjectMaintenanceReason,
): Promise<number> {
  if (actorUserId === null) return 0;
  return withChangeLogMaintenance<ChangeLogActorSubjectClient, number>(
    client,
    reason,
    async (transaction) => {
      const updated = await transaction.changeLog.updateMany({
        // Only rows that never had a snapshot: a copy taken at deletion time must not
        // overwrite a label that was captured while the account still existed.
        where: { actorUserId, actorSubject: null },
        data: { actorSubject: actorUserId, actorType: changeLogActorTypes.user },
      });
      return updated.count;
    },
  );
}

