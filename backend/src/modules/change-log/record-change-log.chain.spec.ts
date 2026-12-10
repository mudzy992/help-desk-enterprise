import { changeLogErrorCodes, changeLogGenesisHash } from './change-log.constants';
import { runWithRequestId } from '../../common/request-context/request-context.storage';
import { changeLogDiffVersions } from './change-log-diff-version';
import {
  changeLogHashVersions,
  computeChangeLogDiffDigest,
  computeChangeLogHash,
} from './compute-change-log-hash';
import { redactChangeLogDiff } from './change-log-redaction';
import { asChangeLogTransaction } from './change-log-transaction';
import { recordChangeLog } from './record-change-log';
import type { ChangeLogDiffPayload, JsonValue } from './change-log.types';

/*
  W3.72 (`BA-clog-08`): the chain is written by the recorder, not by callers, so
  the two facts that matter are pinned here — the row persists its link, and the
  hash describes the row that was actually stored (after redaction), never the one
  the caller handed over.
*/

type Created = { readonly data: Record<string, unknown> };

function chainedClient(actor: { displayName: string } | null = { displayName: 'Amra Hodžić' }) {
  const created: Created[] = [];
  const lookups: { id: string }[] = [];
  const client = {
    // W3.73 (`BA-clog-09`): the recorder reads the actor once, at write time.
    user: {
      findUnique: async ({ where }: { where: { id: string } }) => {
        lookups.push(where);
        return actor;
      },
    },
    $executeRaw: async () => 0,
    changeLog: {
      findFirst: async ({ where }: { where: Record<string, unknown> }) => {
        const partition = where.chainPartition as string;
        const rows = created.filter((entry) => entry.data.chainPartition === partition);
        const last = rows[rows.length - 1];
        return last === undefined
          ? null
          : { createdAt: last.data.createdAt as Date, hash: last.data.hash as string };
      },
      create: async ({ data }: { data: Record<string, unknown> }) => {
        created.push({ data });
        return data;
      },
    },
  };
  return { created, lookups, transaction: asChangeLogTransaction(client) };
}

const diffFor = (after: string): ChangeLogDiffPayload => ({
  action: 'update',
  resourceType: 'setting',
  resourceId: 'private.auth.mode',
  before: { value: 'local' } as JsonValue,
  after: { value: after } as JsonValue,
  changes: [{ op: 'replace', path: '/value', before: 'local', after } as never],
});

describe('recordChangeLog writes a chain link (W3.72)', () => {
  it('persists the link, the partition and the hash beside the row', async () => {
    const { created, transaction } = chainedClient();

    await recordChangeLog(transaction, {
      entityType: 'setting',
      entityId: 'private.auth.mode',
      reason: 'mode changed',
      diff: diffFor('entra_ad'),
      actorUserId: 'user-1',
    });

    expect(created).toHaveLength(1);
    expect(created[0].data).toMatchObject({
      chainPartition: 'setting',
      previousHash: changeLogGenesisHash,
      hashVersion: 4,
    });
    expect(created[0].data.hash).toMatch(/^[0-9a-f]{64}$/u);
    expect(created[0].data.id).toEqual(expect.any(String));
    expect(created[0].data.createdAt).toBeInstanceOf(Date);
  });

  it('links the second row to the first and keeps the order strictly increasing', async () => {
    const { created, transaction } = chainedClient();

    await recordChangeLog(transaction, {
      entityType: 'setting',
      entityId: 'private.auth.mode',
      reason: 'first',
      diff: diffFor('entra_ad'),
      actorUserId: 'user-1',
    });
    await recordChangeLog(transaction, {
      entityType: 'setting',
      entityId: 'private.auth.mode',
      reason: 'second',
      diff: diffFor('local'),
      actorUserId: 'user-1',
    });

    expect(created[1].data.previousHash).toBe(created[0].data.hash);
    expect((created[1].data.createdAt as Date).getTime()).toBeGreaterThan(
      (created[0].data.createdAt as Date).getTime(),
    );
  });

  it('hashes the redacted row, so a verifier reading the stored row agrees', async () => {
    const { created, transaction } = chainedClient();
    const input: ChangeLogDiffPayload = {
      action: 'update',
      resourceType: 'setting',
      resourceId: 'private.smtp.password',
      before: { password: 'old-secret' } as JsonValue,
      after: { password: 'new-secret' } as JsonValue,
      changes: [{ op: 'replace', path: '/password', before: 'old-secret', after: 'new-secret' }],
    };

    await recordChangeLog(transaction, {
      entityType: 'setting',
      entityId: 'private.smtp.password',
      reason: 'rotated',
      diff: input,
      actorUserId: 'user-1',
    });

    const stored = created[0].data;
    const storedDiff = stored.diff as ChangeLogDiffPayload;
    // The secret never reached the row, and the hash describes what did.
    expect(JSON.stringify(storedDiff)).not.toContain('new-secret');
    /*
      W3.75 (`BA-clog-11`): the stored payload is the redacted diff **plus the
      version the writer wrote it under**. The version is inside the diff on
      purpose — the digest the chain commits to covers it, so rewriting a row's
      version breaks the same hash as rewriting its content.
    */
    /* W3.77 (`BA-clog-13`): the stored entries name the change, they do not repeat
       it — the values are in the snapshots the same row stores. */
    expect(JSON.stringify(storedDiff)).toBe(
      JSON.stringify({
        version: changeLogDiffVersions.compact,
        ...redactChangeLogDiff(input).diff,
        changes: [{ op: 'replace', path: '/password' }],
      }),
    );
    expect(stored.hash).toBe(
      computeChangeLogHash({
        previousHash: changeLogGenesisHash,
        id: stored.id as string,
        createdAt: stored.createdAt as Date,
        chainPartition: 'setting',
        entityType: 'setting',
        entityId: 'private.smtp.password',
        reason: 'rotated',
        actorUserId: 'user-1',
        actorType: 'user',
        actorSubject: 'user-1',
        actorLabel: 'Amra Hodžić',
        diffDigest: computeChangeLogDiffDigest(
          storedDiff as unknown as JsonValue,
          changeLogHashVersions.v4,
        ),
      }),
    );
  });

  /*
    W3.73 (`BA-clog-09`): the snapshot is taken from the account as it is at this
    moment, and the row never asks the account again. A rename afterwards is a
    different fact about a different day.
  */
  it('stores the actor snapshot taken at write time (W3.73)', async () => {
    const { created, lookups, transaction } = chainedClient({ displayName: 'Amra Hodžić' });

    await recordChangeLog(transaction, {
      entityType: 'setting',
      entityId: 'private.auth.mode',
      reason: 'mode changed',
      diff: diffFor('entra_ad'),
      actorUserId: 'user-1',
    });

    expect(lookups).toEqual([{ id: 'user-1' }]);
    expect(created[0].data).toMatchObject({
      actorUserId: 'user-1',
      actorType: 'user',
      actorSubject: 'user-1',
      actorLabel: 'Amra Hodžić',
    });
  });

  it('keeps the subject and records no label when the account is already gone', async () => {
    const { created, transaction } = chainedClient(null);

    await recordChangeLog(transaction, {
      entityType: 'setting',
      entityId: 'private.auth.mode',
      reason: 'mode changed',
      diff: diffFor('entra_ad'),
      actorUserId: 'user-1',
    });

    // The row still says who acted; it does not claim a name it could not read.
    expect(created[0].data).toMatchObject({
      actorType: 'user',
      actorSubject: 'user-1',
      actorLabel: null,
    });
  });

  it('records a system action as a system row, not as an anonymous user', async () => {
    const { created, lookups, transaction } = chainedClient();

    await recordChangeLog(transaction, {
      entityType: 'setting',
      entityId: 'private.auth.mode',
      reason: 'seeded by migration',
      diff: diffFor('entra_ad'),
      actorUserId: null,
    });

    expect(lookups).toEqual([]);
    expect(created[0].data).toMatchObject({
      actorUserId: null,
      actorType: 'system',
      actorSubject: null,
      actorLabel: null,
    });
  });

  it('writes nothing when the row is refused, so no link is spent on it', async () => {
    const { created, transaction } = chainedClient();

    await expect(
      recordChangeLog(transaction, {
        entityType: 'setting',
        entityId: 'private.auth.mode',
        reason: '   ',
        diff: diffFor('entra_ad'),
        actorUserId: 'user-1',
      }),
    ).rejects.toThrow();

    expect(created).toHaveLength(0);
  });
});

/*
  W3.78 (`BA-clog-14`): the row names its request, its cause and (when the caller
  supplies one) its idempotency key — and those fields are inside the hash, so a
  rewritten correlation stops verifying.
*/
describe('recordChangeLog correlation (W3.78)', () => {
  const input = {
    entityType: 'setting',
    entityId: 'private.auth.mode',
    reason: 'mode changed',
    actorUserId: 'user-1',
  };

  it('writes the ambient request id and the cause the caller named', async () => {
    const { created, transaction } = chainedClient();
    await runWithRequestId('req-42', () =>
      recordChangeLog(transaction, {
        ...input,
        diff: diffFor('entra_ad'),
        causationId: 'config-version-7',
        idempotencyKey: 'op-1',
      }),
    );

    const stored = created[0]?.data;
    expect(stored).toMatchObject({
      requestId: 'req-42',
      causationId: 'config-version-7',
      idempotencyKey: 'op-1',
      hashVersion: 4,
    });
    // The hash the verifier would compute includes them, so they are evidence too.
    expect(stored?.hash).toBe(
      computeChangeLogHash({
        previousHash: changeLogGenesisHash,
        id: stored?.id as string,
        createdAt: stored?.createdAt as Date,
        chainPartition: 'setting',
        entityType: input.entityType,
        entityId: input.entityId,
        reason: input.reason,
        actorUserId: input.actorUserId,
        actorType: 'user',
        actorSubject: 'user-1',
        actorLabel: 'Amra Hodžić',
        requestId: 'req-42',
        causationId: 'config-version-7',
        idempotencyKey: 'op-1',
        diffDigest: computeChangeLogDiffDigest(stored?.diff as never, changeLogHashVersions.v4),
      }),
    );
  });

  it('writes null, not an invented id, outside a request', async () => {
    const { created, transaction } = chainedClient();
    await recordChangeLog(transaction, { ...input, diff: diffFor('local') });

    expect(created[0]?.data).toMatchObject({
      requestId: null,
      causationId: null,
      idempotencyKey: null,
    });
  });

  it('names a replay instead of passing the driver conflict on', async () => {
    const { transaction } = chainedClient();
    // The unique index on (entityType, idempotencyKey) rejects the second row.
    const replaying = {
      ...transaction,
    } as typeof transaction;
    (replaying as unknown as { changeLog: { create: () => Promise<never> } }).changeLog.create =
      async () => {
        throw Object.assign(new Error('Unique constraint failed'), { code: 'P2002' });
      };

    await expect(
      recordChangeLog(replaying, { ...input, diff: diffFor('entra_ad'), idempotencyKey: 'op-1' }),
    ).rejects.toMatchObject({ code: changeLogErrorCodes.idempotencyReplay });
  });

  it('does not translate a conflict that is not about the idempotency key', async () => {
    const { transaction } = chainedClient();
    const failing = { ...transaction } as typeof transaction;
    (failing as unknown as { changeLog: { create: () => Promise<never> } }).changeLog.create =
      async () => {
        throw Object.assign(new Error('Unique constraint failed'), { code: 'P2002' });
      };

    // No key supplied: the conflict is about something else, and hiding it would
    // report a cause this function does not know.
    await expect(
      recordChangeLog(failing, { ...input, diff: diffFor('entra_ad') }),
    ).rejects.toThrow('Unique constraint failed');
  });
});
