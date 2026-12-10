import { changeLogGenesisHash } from './change-log.constants';
import {
  appendChangeLogChainEntry,
  changeLogChainPartitionOf,
} from './append-change-log-chain-entry';
import {
  changeLogHashVersions,
  computeChangeLogDiffDigest,
  computeChangeLogHash,
} from './compute-change-log-hash';

/*
  W3.72 (`BA-clog-08`): the writing half of the chain.

  Three properties are worth a test and all three are about honesty rather than
  mechanics: a first row links to the genesis digest, every later row links to the
  row before it, and the order the chain claims is the order it wrote — two rows in
  the same millisecond must not leave the verifier to guess which came first.
*/

function clientDouble(head: { readonly createdAt: Date; readonly hash: string } | null) {
  const locks: readonly unknown[][] = [];
  const queries: Record<string, unknown>[] = [];
  return {
    locks,
    queries,
    client: {
      changeLog: {
        create: async () => ({}),
        findFirst: async (args: Record<string, unknown>) => {
          queries.push(args);
          return head;
        },
      },
      $executeRaw: async (_strings: TemplateStringsArray, ...values: unknown[]) => {
        (locks as unknown[][]).push(values);
        return 0;
      },
    },
  };
}

const input = {
  entityType: 'setting',
  entityId: 'private.auth.mode',
  reason: 'mode changed',
  diff: { changes: [] } as never,
  actorUserId: 'user-1',
};

describe('appendChangeLogChainEntry (W3.72)', () => {
  it('starts a partition at the genesis digest', async () => {
    const { client } = clientDouble(null);

    const fields = await appendChangeLogChainEntry(client, {
      ...input,
      now: new Date('2026-12-21T09:00:00.000Z'),
    });

    expect(fields).toMatchObject({
      previousHash: changeLogGenesisHash,
      chainPartition: 'setting',
      hashVersion: 4,
      createdAt: new Date('2026-12-21T09:00:00.000Z'),
    });
    expect(fields.hash).toBe(
      computeChangeLogHash({
        previousHash: changeLogGenesisHash,
        id: fields.id,
        createdAt: fields.createdAt,
        chainPartition: 'setting',
        entityType: input.entityType,
        entityId: input.entityId,
        reason: input.reason,
        actorUserId: input.actorUserId,
        // W3.73: an input without a snapshot is hashed as `user` + the id, with no
        // label — a link is never built from a name nobody supplied.
        actorType: 'user',
        actorSubject: 'user-1',
        actorLabel: null,
        diffDigest: computeChangeLogDiffDigest(input.diff, changeLogHashVersions.v4),
      }),
    );
  });

  it('commits the actor snapshot into the link (W3.73)', async () => {
    const { client } = clientDouble(null);
    const actor = { actorType: 'user', actorSubject: 'user-1', actorLabel: 'Amra Hodžić' } as const;

    const withLabel = await appendChangeLogChainEntry(client, { ...input, actor });
    const withoutLabel = await appendChangeLogChainEntry(client, {
      ...input,
      actor: { ...actor, actorLabel: null },
      now: new Date('2026-12-21T09:30:00.000Z'),
    });
    const renamed = await appendChangeLogChainEntry(client, {
      ...input,
      actor: { ...actor, actorLabel: 'Amra H.' },
      now: new Date('2026-12-21T09:31:00.000Z'),
    });

    expect(withLabel.hashVersion).toBe(changeLogHashVersions.v4);
    expect(
      computeChangeLogHash({
        previousHash: changeLogGenesisHash,
        id: withLabel.id,
        createdAt: withLabel.createdAt,
        chainPartition: 'setting',
        entityType: input.entityType,
        entityId: input.entityId,
        reason: input.reason,
        actorUserId: input.actorUserId,
        actorType: actor.actorType,
        actorSubject: actor.actorSubject,
        actorLabel: actor.actorLabel,
        diffDigest: computeChangeLogDiffDigest(input.diff, changeLogHashVersions.v4),
      }),
    ).toBe(withLabel.hash);
    // The label is content: two links that differ only in the name are two hashes.
    expect(renamed.hash).not.toBe(withoutLabel.hash);
  });

  it('hashes a system action as a system row, not as an anonymous user', async () => {
    const { client } = clientDouble(null);

    const fields = await appendChangeLogChainEntry(client, { ...input, actorUserId: null });

    expect(
      computeChangeLogHash({
        previousHash: changeLogGenesisHash,
        id: fields.id,
        createdAt: fields.createdAt,
        chainPartition: 'setting',
        entityType: input.entityType,
        entityId: input.entityId,
        reason: input.reason,
        actorUserId: null,
        actorType: 'system',
        actorSubject: null,
        actorLabel: null,
        diffDigest: computeChangeLogDiffDigest(input.diff, changeLogHashVersions.v4),
      }),
    ).toBe(fields.hash);
  });

  it('links to the head it read, not to the row it happens to be next to', async () => {
    const head = {
      createdAt: new Date('2026-12-21T08:00:00.000Z'),
      hash: 'c'.repeat(64),
    };
    const { client } = clientDouble(head);

    const fields = await appendChangeLogChainEntry(client, input);

    expect(fields.previousHash).toBe(head.hash);
  });

  it('places the new row at least one millisecond after its head', async () => {
    const head = { createdAt: new Date('2026-12-21T09:00:00.000Z'), hash: 'c'.repeat(64) };
    const { client } = clientDouble(head);

    const fields = await appendChangeLogChainEntry(client, {
      ...input,
      now: new Date('2026-12-21T09:00:00.000Z'),
    });

    expect(fields.createdAt.getTime()).toBe(head.createdAt.getTime() + 1);
  });

  it('keeps a later clock reading instead of clamping it to the head', async () => {
    const head = { createdAt: new Date('2026-12-21T09:00:00.000Z'), hash: 'c'.repeat(64) };
    const { client } = clientDouble(head);

    const fields = await appendChangeLogChainEntry(client, {
      ...input,
      now: new Date('2026-12-21T10:00:00.000Z'),
    });

    expect(fields.createdAt).toEqual(new Date('2026-12-21T10:00:00.000Z'));
  });

  it('takes the transaction-scoped lock before it reads the head', async () => {
    const { client, locks, queries } = clientDouble(null);

    await appendChangeLogChainEntry(client, input);

    expect(locks).toHaveLength(1);
    expect(queries).toHaveLength(1);
    // Two values: the fixed chain key and the partition's derived key.
    expect((locks as unknown[][])[0]).toHaveLength(2);
    expect(queries[0]).toMatchObject({
      where: { chainPartition: 'setting', hash: { not: null } },
    });
  });

  it('partitions by entity type so one domain cannot stall another', () => {
    expect(changeLogChainPartitionOf('ticket')).toBe('ticket');
    expect(changeLogChainPartitionOf('setting')).not.toBe(changeLogChainPartitionOf('ticket'));
  });

  it('gives two appends different identities', async () => {
    const { client } = clientDouble(null);

    const first = await appendChangeLogChainEntry(client, input);
    const second = await appendChangeLogChainEntry(client, input);

    expect(first.id).not.toBe(second.id);
    expect(first.hash).not.toBe(second.hash);
  });
});
