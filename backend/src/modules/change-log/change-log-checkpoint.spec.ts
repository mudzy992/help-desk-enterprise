import { ChangeLogError } from './change-log.error';
import {
  buildChangeLogCheckpoint,
  checkpointStartHeads,
  computeChangeLogHeadsDigest,
  isCoveredByCheckpoint,
  readChangeLogCheckpointHeads,
  type ChangeLogCheckpointHead,
} from './change-log-checkpoint';

/*
  W3.72 (`BA-clog-08`): a checkpoint answers two questions — "where does
  verification start?" and "which rows are already covered?" — and it must answer
  them the same way twice, or the two answers become two different histories.
*/

const heads: Record<string, ChangeLogCheckpointHead> = {
  setting: {
    hash: 'a'.repeat(64),
    throughCreatedAt: '2026-12-20T10:00:00.000Z',
    throughId: 'row-9',
  },
  ticket: {
    hash: 'b'.repeat(64),
    throughCreatedAt: '2026-12-20T11:00:00.000Z',
    throughId: 'row-12',
  },
};

describe('change-log checkpoint (W3.72)', () => {
  it('digests the head map independently of key order', () => {
    expect(computeChangeLogHeadsDigest({ setting: heads.setting, ticket: heads.ticket })).toBe(
      computeChangeLogHeadsDigest({ ticket: heads.ticket, setting: heads.setting }),
    );
  });

  it('digests the boundary, not only the hash', () => {
    expect(computeChangeLogHeadsDigest(heads)).not.toBe(
      computeChangeLogHeadsDigest({
        ...heads,
        setting: { ...heads.setting, throughId: 'row-10' },
      }),
    );
  });

  it('stores the heads sorted so a stored checkpoint reads like a published one', () => {
    const checkpoint = buildChangeLogCheckpoint({
      partitionHeads: { ticket: heads.ticket, setting: heads.setting },
      rowCount: 42,
      note: 'before the monthly archive',
      createdAt: new Date('2026-12-31T23:00:00.000Z'),
    });

    expect(Object.keys(checkpoint.partitionHeads)).toEqual(['setting', 'ticket']);
    expect(checkpoint).toMatchObject({
      rowCount: 42,
      note: 'before the monthly archive',
      headsDigest: computeChangeLogHeadsDigest(heads),
    });
  });

  it('omits the note when there is nothing to say', () => {
    const checkpoint = buildChangeLogCheckpoint({ partitionHeads: heads, rowCount: 1 });
    expect('note' in checkpoint).toBe(false);
  });

  it('reads a stored head map back', () => {
    expect(readChangeLogCheckpointHeads(heads)).toEqual(heads);
  });

  it('refuses a head that is not a digest instead of verifying against it', () => {
    expect(() => readChangeLogCheckpointHeads({ setting: { ...heads.setting, hash: 'nope' } })).toThrow(
      ChangeLogError,
    );
  });

  it('refuses a boundary without a timestamp or a row id', () => {
    expect(() =>
      readChangeLogCheckpointHeads({ setting: { ...heads.setting, throughCreatedAt: 'yesterday' } }),
    ).toThrow(ChangeLogError);
    expect(() =>
      readChangeLogCheckpointHeads({ setting: { ...heads.setting, throughId: '' } }),
    ).toThrow(ChangeLogError);
  });

  it('refuses a stored checkpoint that is not a map', () => {
    expect(() => readChangeLogCheckpointHeads([])).toThrow(ChangeLogError);
    expect(() => readChangeLogCheckpointHeads(null)).toThrow(ChangeLogError);
  });

  it('starts verification from the plain heads', () => {
    expect(checkpointStartHeads(heads)).toEqual({
      setting: heads.setting.hash,
      ticket: heads.ticket.hash,
    });
  });

  it('counts a covered row by timestamp, then by id', () => {
    const covered = isCoveredByCheckpoint(
      { chainPartition: 'setting', createdAt: new Date('2026-12-20T10:00:00.000Z'), id: 'row-8' },
      heads,
    );
    const sameMillisecondLater = isCoveredByCheckpoint(
      { chainPartition: 'setting', createdAt: new Date('2026-12-20T10:00:00.000Z'), id: 'row-99' },
      heads,
    );
    const newer = isCoveredByCheckpoint(
      { chainPartition: 'setting', createdAt: new Date('2026-12-21T10:00:00.000Z'), id: 'row-1' },
      heads,
    );

    expect(covered).toBe(true);
    expect(sameMillisecondLater).toBe(false);
    expect(newer).toBe(false);
  });

  it('does not treat an unknown partition as covered', () => {
    expect(
      isCoveredByCheckpoint(
        {
          chainPartition: 'routing_rule',
          createdAt: new Date('2026-01-01T00:00:00.000Z'),
          id: 'row-1',
        },
        heads,
      ),
    ).toBe(false);
  });
});
