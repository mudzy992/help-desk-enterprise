import { changeLogGenesisHash } from './change-log.constants';
import {
  computeChangeLogDiffDigest,
  computeChangeLogHash,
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

function chainOf(
  rows: readonly { id: string; value: string; partition?: string; at?: string }[],
  options: { readonly tamperIndex?: number } = {},
): ChangeLogChainRecord[] {
  const heads = new Map<string, string>();
  return rows.map((row, index) => {
    const partition = row.partition ?? 'setting';
    const previousHash = heads.get(partition) ?? changeLogGenesisHash;
    const createdAt = new Date(row.at ?? `2026-12-21T09:00:0${index}.000Z`);
    const recordDiff = diff(row.value);
    const hash = computeChangeLogHash({
      previousHash,
      id: row.id,
      createdAt,
      chainPartition: partition,
      entityType: partition,
      entityId: `entity-${row.id}`,
      reason: `reason ${row.id}`,
      actorUserId: 'user-1',
      diffDigest: computeChangeLogDiffDigest(recordDiff),
    });
    heads.set(partition, hash);
    const isTampered = index === options.tamperIndex;
    return {
      id: row.id,
      entityType: partition,
      entityId: `entity-${row.id}`,
      reason: `reason ${row.id}`,
      actorUserId: 'user-1',
      diff: isTampered ? diff('rewritten') : recordDiff,
      createdAt,
      hashVersion: 1,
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
});
