import { changeLogGenesisHash } from './change-log.constants';
import {
  changeLogHashVersions,
  computeChangeLogDiffDigest,
  computeChangeLogHash,
  type ChangeLogHashedVersion,
} from './compute-change-log-hash';
import {
  verifyChangeLogChain,
  type ChangeLogChainRecord,
} from './verify-change-log-chain';

/*
  W3.72 (`BA-clog-08`): what the verifier must and must not say.

  A chain is only worth writing if reading it is honest. These tests pin the three
  ways it can fail, the one way it must refuse to claim success (rows written
  before the chain existed), and the checkpoint that separates "purged by policy"
  from "deleted by someone".
*/

const diff = (value: string) => ({ changes: [], before: value, after: value }) as never;

const actorLabel = 'Amra Hodžić';

function chainOf(
  rows: readonly { id: string; value: string; partition?: string; at?: string }[],
  options: {
    readonly tamperIndex?: number;
    /** W3.73: rows carry the envelope they were written under. */
    readonly version?: ChangeLogHashedVersion;
  } = {},
): ChangeLogChainRecord[] {
  const version = options.version ?? changeLogHashVersions.v2;
  const heads = new Map<string, string>();
  return rows.map((row, index) => {
    const partition = row.partition ?? 'setting';
    const previousHash = heads.get(partition) ?? changeLogGenesisHash;
    const createdAt = new Date(row.at ?? `2026-12-21T09:00:0${index}.000Z`);
    const recordDiff = diff(row.value);
    const hash = computeChangeLogHash(
      {
        previousHash,
        id: row.id,
        createdAt,
        chainPartition: partition,
        entityType: partition,
        entityId: `entity-${row.id}`,
        reason: `reason ${row.id}`,
        actorUserId: 'user-1',
        actorType: version === changeLogHashVersions.v2 ? 'user' : null,
        actorSubject: version === changeLogHashVersions.v2 ? 'user-1' : null,
        actorLabel: version === changeLogHashVersions.v2 ? actorLabel : null,
        diffDigest: computeChangeLogDiffDigest(recordDiff, version),
      },
      version,
    );
    heads.set(partition, hash);
    const isTampered = index === options.tamperIndex;
    return {
      id: row.id,
      entityType: partition,
      entityId: `entity-${row.id}`,
      reason: `reason ${row.id}`,
      actorUserId: 'user-1',
      actorType: version === changeLogHashVersions.v2 ? 'user' : null,
      actorSubject: version === changeLogHashVersions.v2 ? 'user-1' : null,
      actorLabel: version === changeLogHashVersions.v2 ? actorLabel : null,
      diff: isTampered ? diff('rewritten') : recordDiff,
      createdAt,
      hashVersion: version,
      chainPartition: partition,
      previousHash,
      hash,
      sealedAt: null,
    };
  });
}

describe('verifyChangeLogChain (W3.72)', () => {
  it('accepts an intact chain and reports its head', () => {
    const records = chainOf([
      { id: 'a', value: 'one' },
      { id: 'b', value: 'two' },
      { id: 'c', value: 'three' },
    ]);

    const result = verifyChangeLogChain({ records });

    expect(result).toMatchObject({ ok: true, checked: 3, legacy: 0, sealed: 0 });
    if (result.ok) expect(result.heads.setting).toBe(records[2].hash);
  });

  it('accepts the chain regardless of the order the reader returned rows in', () => {
    const records = chainOf([
      { id: 'a', value: 'one' },
      { id: 'b', value: 'two' },
    ]);

    expect(verifyChangeLogChain({ records: [...records].reverse() }).ok).toBe(true);
  });

  it('names the row whose content no longer matches its hash', () => {
    const records = chainOf(
      [
        { id: 'a', value: 'one' },
        { id: 'b', value: 'two' },
      ],
      { tamperIndex: 0 },
    );

    const result = verifyChangeLogChain({ records });

    expect(result).toMatchObject({
      ok: false,
      reason: 'HASH_MISMATCH',
      recordId: 'a',
      partition: 'setting',
      position: 0,
      checked: 0,
    });
  });

  it('names the row that no longer links, i.e. a row was removed or inserted', () => {
    const records = chainOf([
      { id: 'a', value: 'one' },
      { id: 'b', value: 'two' },
      { id: 'c', value: 'three' },
    ]);
    const withoutMiddle = [records[0], records[2]];

    const result = verifyChangeLogChain({ records: withoutMiddle });

    expect(result).toMatchObject({
      ok: false,
      reason: 'LINK_MISMATCH',
      recordId: 'c',
      expectedHash: records[0].hash,
      actualHash: records[1].hash,
    });
  });

  it('keeps one chain per partition and does not compare across them', () => {
    const records = chainOf([
      { id: 'a', value: 'one', partition: 'setting' },
      { id: 'b', value: 'two', partition: 'routing_rule' },
      { id: 'c', value: 'three', partition: 'setting' },
    ]);

    const result = verifyChangeLogChain({ records });

    expect(result).toMatchObject({ ok: true, checked: 3, partitions: 2 });
    if (result.ok) {
      expect(result.heads.routing_rule).toBe(records[1].hash);
      expect(result.heads.setting).toBe(records[2].hash);
    }
  });

  it('counts pre-chain rows instead of claiming they are fine', () => {
    const legacy: ChangeLogChainRecord = {
      id: 'legacy',
      entityType: 'setting',
      entityId: 'entity-legacy',
      reason: 'before the chain',
      actorUserId: null,
      diff: diff('old'),
      createdAt: new Date('2026-12-20T09:00:00.000Z'),
      hashVersion: 0,
      chainPartition: 'setting',
      previousHash: null,
      hash: null,
      sealedAt: null,
    };
    const records = chainOf([
      { id: 'a', value: 'one', at: '2026-12-21T09:00:01.000Z' },
    ]);

    const result = verifyChangeLogChain({ records: [legacy, ...records] });

    expect(result).toMatchObject({ ok: true, checked: 1, legacy: 1 });
  });

  it('refuses a pre-chain row that appears after hashed rows', () => {
    const records = chainOf([{ id: 'a', value: 'one' }]);
    const injected: ChangeLogChainRecord = {
      ...records[0],
      id: 'injected',
      hashVersion: 0,
      hash: null,
      previousHash: null,
      createdAt: new Date('2026-12-21T09:00:09.000Z'),
    };

    const result = verifyChangeLogChain({ records: [records[0], injected] });

    expect(result).toMatchObject({ ok: false, reason: 'LEGACY_AFTER_CHAIN', recordId: 'injected' });
  });

  it('continues from a checkpoint instead of demanding the genesis row', () => {
    const records = chainOf([
      { id: 'a', value: 'one' },
      { id: 'b', value: 'two' },
      { id: 'c', value: 'three' },
    ]);

    const afterCheckpoint = verifyChangeLogChain({
      records: [records[2]],
      start: { partitionHeads: { setting: records[1].hash as string }, checkpointId: 'cp-1' },
    });

    expect(afterCheckpoint).toMatchObject({ ok: true, checked: 1 });
  });

  it('treats a wrong checkpoint head as a break, not as a fresh chain', () => {
    const records = chainOf([{ id: 'a', value: 'one' }]);

    const result = verifyChangeLogChain({
      records,
      start: { partitionHeads: { setting: 'f'.repeat(64) } },
    });

    expect(result).toMatchObject({ ok: false, reason: 'LINK_MISMATCH', recordId: 'a' });
  });

  it('verifies the link of a sealed row but does not claim its content', () => {
    const records = chainOf([
      { id: 'a', value: 'one' },
      { id: 'b', value: 'two' },
    ]);
    const sealed = {
      ...records[0],
      // Content rewritten by anonymization after the row was written.
      diff: diff('redacted'),
      sealedAt: new Date('2026-12-22T09:00:00.000Z'),
    };

    const result = verifyChangeLogChain({ records: [sealed, records[1]] });

    expect(result).toMatchObject({ ok: true, checked: 2, sealed: 1 });
  });

  it('does not verify content of a sealed row that was never hashed', () => {
    const records = chainOf([{ id: 'a', value: 'one' }]);
    const sealedLegacy: ChangeLogChainRecord = {
      ...records[0],
      id: 'legacy-sealed',
      hashVersion: 0,
      hash: null,
      previousHash: null,
      sealedAt: new Date('2026-12-22T09:00:00.000Z'),
      createdAt: new Date('2026-12-20T09:00:00.000Z'),
    };

    expect(verifyChangeLogChain({ records: [sealedLegacy, records[0]] })).toMatchObject({
      ok: true,
      checked: 1,
      legacy: 1,
    });
  });

  /*
    W3.73 (`BA-clog-09`): attribution is part of the row, so it is part of what
    the chain can catch. A re-attributed row is a rewritten row.
  */
  describe('actor snapshot in the envelope', () => {
    it('verifies a row written under the older v1 envelope', () => {
      const records = chainOf(
        [
          { id: 'a', value: 'one' },
          { id: 'b', value: 'two' },
        ],
        { version: changeLogHashVersions.v1 },
      );

      expect(verifyChangeLogChain({ records })).toMatchObject({
        ok: true,
        checked: 2,
        legacy: 0,
      });
    });

    it('does not read a v1 row with the v2 envelope', () => {
      const records = chainOf([{ id: 'a', value: 'one' }], { version: changeLogHashVersions.v1 });

      // Same row, claimed to be v2: the envelope no longer matches its content.
      const relabelled = [{ ...records[0], hashVersion: changeLogHashVersions.v2 }];

      expect(verifyChangeLogChain({ records: relabelled })).toMatchObject({
        ok: false,
        reason: 'HASH_MISMATCH',
        recordId: 'a',
      });
    });

    it('names the row whose actor label was rewritten', () => {
      const records = chainOf([
        { id: 'a', value: 'one' },
        { id: 'b', value: 'two' },
      ]);
      const renamed = [records[0], { ...records[1], actorLabel: 'Neko Drugi' }];

      expect(verifyChangeLogChain({ records: renamed })).toMatchObject({
        ok: false,
        reason: 'HASH_MISMATCH',
        recordId: 'b',
      });
    });

    it('names the row whose actor was swapped', () => {
      const records = chainOf([{ id: 'a', value: 'one' }]);
      const swapped = [{ ...records[0], actorSubject: 'user-2', actorUserId: null }];

      expect(verifyChangeLogChain({ records: swapped })).toMatchObject({
        ok: false,
        reason: 'HASH_MISMATCH',
        recordId: 'a',
      });
    });

    /*
      W3.81 (`BA-clog-17`): v4 keeps the v3 envelope and changes only the rule the
      diff digest was taken under. The row's own `hashVersion` selects that rule, so a
      v4 row verifies under code-point order and a v3 row still verifies under the
      collation order it was written with — an old row must not read as tampered just
      because a newer build verifies it.
    */
    it('verifies a v4 row, whose diff digest follows code-point order', () => {
      const records = chainOf(
        [
          { id: 'a', value: 'one' },
          { id: 'b', value: 'two' },
        ],
        { version: changeLogHashVersions.v4 },
      );

      expect(records.map((record) => record.hashVersion)).toEqual([4, 4]);
      expect(verifyChangeLogChain({ records })).toMatchObject({ ok: true, checked: 2 });
    });

    it('does not read a v3 row with the v4 digest rule', () => {
      const records = chainOf([{ id: 'a', value: 'one' }], {
        version: changeLogHashVersions.v3,
      });
      // A diff whose keys collation and code points order differently: `Z` (90) sorts
      // before `a` (97) by code point, and after it in collation.
      const disputed = { changes: [], before: { Z: 1, a: 2 }, after: { Z: 1, a: 2 } } as never;
      const rewritten = [
        {
          ...records[0],
          diff: disputed,
          hash: computeChangeLogHash(
            {
              previousHash: changeLogGenesisHash,
              id: 'a',
              createdAt: records[0]?.createdAt as Date,
              chainPartition: 'setting',
              entityType: 'setting',
              entityId: 'entity-a',
              reason: 'reason a',
              actorUserId: 'user-1',
              actorType: null,
              actorSubject: null,
              actorLabel: null,
              diffDigest: computeChangeLogDiffDigest(disputed, changeLogHashVersions.v4),
            },
            changeLogHashVersions.v4,
          ),
        },
      ];

      expect(verifyChangeLogChain({ records: rewritten })).toMatchObject({
        ok: false,
        reason: 'HASH_MISMATCH',
        recordId: 'a',
      });
    });

    it('verifies a chain that mixes a v3 row with a v4 row', () => {
      const older = chainOf([{ id: 'a', value: 'one' }], {
        version: changeLogHashVersions.v3,
      });
      const newer = chainOf([{ id: 'b', value: 'two', at: '2026-12-21T09:00:09.000Z' }], {
        version: changeLogHashVersions.v4,
      });
      const second = {
        ...(newer[0] as ChangeLogChainRecord),
        previousHash: older[0]?.hash as string,
      };
      const relinked = {
        ...second,
        hash: computeChangeLogHash(
          {
            previousHash: second.previousHash,
            id: second.id,
            createdAt: second.createdAt,
            chainPartition: second.chainPartition,
            entityType: second.entityType,
            entityId: second.entityId,
            reason: second.reason,
            actorUserId: second.actorUserId,
            actorType: second.actorType,
            actorSubject: second.actorSubject,
            actorLabel: second.actorLabel,
            diffDigest: computeChangeLogDiffDigest(second.diff, changeLogHashVersions.v4),
          },
          changeLogHashVersions.v4,
        ),
      };

      expect(verifyChangeLogChain({ records: [...older, relinked] })).toMatchObject({
        ok: true,
        checked: 2,
      });
    });

    it('refuses a hash version it cannot read instead of calling it intact', () => {
      const records = chainOf([{ id: 'a', value: 'one' }]);
      const unknown = [{ ...records[0], hashVersion: 7 }];

      expect(verifyChangeLogChain({ records: unknown })).toMatchObject({
        ok: false,
        reason: 'HASH_MISMATCH',
        recordId: 'a',
      });
    });
  });
});
