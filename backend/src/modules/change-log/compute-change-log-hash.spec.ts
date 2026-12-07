import { changeLogGenesisHash } from './change-log.constants';
import {
  buildChangeLogHashPayload,
  computeChangeLogDiffDigest,
  computeChangeLogHash,
  type ChangeLogHashInput,
} from './compute-change-log-hash';

/*
  W3.72 (`BA-clog-08`): the envelope is the contract. Every field below is part of
  what a row *is*; if one of them can change without changing the hash, the chain
  proves nothing about that field.
*/

const baseInput = (overrides: Partial<ChangeLogHashInput> = {}): ChangeLogHashInput => ({
  previousHash: changeLogGenesisHash,
  id: 'row-1',
  createdAt: new Date('2026-12-21T09:00:00.000Z'),
  chainPartition: 'setting',
  entityType: 'setting',
  entityId: 'private.auth.mode',
  reason: 'mode changed',
  actorUserId: 'user-1',
  diffDigest: computeChangeLogDiffDigest({ changes: [], before: null, after: null } as never),
  ...overrides,
});

describe('computeChangeLogHash (W3.72)', () => {
  it('is stable for the same row', () => {
    expect(computeChangeLogHash(baseInput())).toBe(computeChangeLogHash(baseInput()));
    expect(computeChangeLogHash(baseInput())).toMatch(/^[0-9a-f]{64}$/u);
  });

  it.each<[string, Partial<ChangeLogHashInput>]>([
    ['previous hash', { previousHash: 'a'.repeat(64) }],
    ['id', { id: 'row-2' }],
    ['createdAt', { createdAt: new Date('2026-12-21T09:00:00.001Z') }],
    ['partition', { chainPartition: 'routing_rule' }],
    ['entity type', { entityType: 'ticket' }],
    ['entity id', { entityId: 'ticket-9' }],
    ['reason', { reason: 'another reason' }],
    ['actor', { actorUserId: 'user-2' }],
    ['diff digest', { diffDigest: 'b'.repeat(64) }],
  ])('changes when the %s changes', (_label, overrides) => {
    expect(computeChangeLogHash(baseInput(overrides))).not.toBe(
      computeChangeLogHash(baseInput()),
    );
  });

  it('treats a missing actor differently from an empty one', () => {
    expect(computeChangeLogHash(baseInput({ actorUserId: null }))).not.toBe(
      computeChangeLogHash(baseInput({ actorUserId: '' })),
    );
  });

  it('hashes the payload, not the object key order of the caller', () => {
    const payload = buildChangeLogHashPayload(baseInput());
    expect(Object.keys(JSON.parse(payload) as object)).toEqual([
      'v',
      'prev',
      'id',
      'at',
      'partition',
      'entityType',
      'entityId',
      'reason',
      'actorUserId',
      'diff',
    ]);
    expect(JSON.parse(payload)).toMatchObject({
      v: 1,
      prev: changeLogGenesisHash,
      id: 'row-1',
      at: '2026-12-21T09:00:00.000Z',
    });
  });

  it('digests a diff independently of key order', () => {
    expect(computeChangeLogDiffDigest({ b: 1, a: { d: 2, c: 3 } } as never)).toBe(
      computeChangeLogDiffDigest({ a: { c: 3, d: 2 }, b: 1 } as never),
    );
  });

  it('digests a diff by its values, not by its formatting', () => {
    expect(computeChangeLogDiffDigest({ a: [1, 2] } as never)).not.toBe(
      computeChangeLogDiffDigest({ a: [2, 1] } as never),
    );
  });
});
