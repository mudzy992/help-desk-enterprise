import { changeLogGenesisHash } from './change-log.constants';
import { computeChangeLogDiffDigest, computeChangeLogHash } from './compute-change-log-hash';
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

function chainedClient() {
  const created: Created[] = [];
  const client = {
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
  return { created, transaction: asChangeLogTransaction(client) };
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
      hashVersion: 1,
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
    expect(JSON.stringify(storedDiff)).toBe(
      JSON.stringify(redactChangeLogDiff(input).diff),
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
        diffDigest: computeChangeLogDiffDigest(storedDiff as unknown as JsonValue),
      }),
    );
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
