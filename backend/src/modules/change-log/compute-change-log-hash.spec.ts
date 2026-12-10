import { changeLogGenesisHash } from './change-log.constants';
import {
  buildChangeLogHashPayload,
  changeLogHashVersions,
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
  diffDigest: computeChangeLogDiffDigest(
    { changes: [], before: null, after: null } as never,
    changeLogHashVersions.v4,
  ),
  ...overrides,
});

describe('computeChangeLogHash (W3.72)', () => {
  it('commits to the correlation ids in v3 (W3.78)', () => {
    const correlated: Partial<ChangeLogHashInput> = {
      requestId: 'req-1',
      causationId: 'change-7',
      idempotencyKey: 'op-9',
    };
    expect(computeChangeLogHash(baseInput(correlated))).not.toBe(computeChangeLogHash(baseInput()));
    // Each one on its own changes the hash: they are separate claims, not a blob.
    for (const key of ['requestId', 'causationId', 'idempotencyKey'] as const) {
      expect(computeChangeLogHash(baseInput({ [key]: 'x-1' }))).not.toBe(
        computeChangeLogHash(baseInput()),
      );
    }
    // The same values hash the same, whatever order a caller names them in.
    expect(
      computeChangeLogHash(baseInput({ requestId: 'req-1', causationId: 'change-7' })),
    ).toBe(computeChangeLogHash(baseInput({ causationId: 'change-7', requestId: 'req-1' })));
  });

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
    const payload = buildChangeLogHashPayload(changeLogHashVersions.v2, baseInput());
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
      'actorType',
      'actorSubject',
      'actorLabel',
    ]);
    expect(JSON.parse(payload)).toMatchObject({
      v: 2,
      prev: changeLogGenesisHash,
      id: 'row-1',
      at: '2026-12-21T09:00:00.000Z',
    });
  });

  it('digests a diff independently of key order', () => {
    expect(
      computeChangeLogDiffDigest({ b: 1, a: { d: 2, c: 3 } } as never, changeLogHashVersions.v4),
    ).toBe(
      computeChangeLogDiffDigest({ a: { c: 3, d: 2 }, b: 1 } as never, changeLogHashVersions.v4),
    );
  });

  /*
    W3.81 (`BA-clog-17`): the two digest rules are pinned, not just different. The v1–v3
    value is a **contract with history** — every row written before v4 verified against
    it, so a change here would silently turn intact rows into tampered ones. The v4 value
    is a contract with the future: code-point order is UTF-8 byte order, so it is the
    same on every runtime and every ICU build.
  */
  it('pins the digest of each rule for a diff the two orders disagree about', () => {
    const disputed = { Z: 1, a: 2 } as never;
    expect(computeChangeLogDiffDigest(disputed, changeLogHashVersions.v3)).toBe(
      '904baf6c3b55f398cb3d7d18b7b2a5ff2b3e2cef2e9b0b2761fd3c6de6f6882d',
    );
    expect(computeChangeLogDiffDigest(disputed, changeLogHashVersions.v4)).toBe(
      'b19fcf144d639e7ba9a9d01385685d8aa19699bff9fa3e916f61935afabcd8e9',
    );
  });

  it('digests a diff by its values, not by its formatting', () => {
    expect(
      computeChangeLogDiffDigest({ a: [1, 2] } as never, changeLogHashVersions.v4),
    ).not.toBe(computeChangeLogDiffDigest({ a: [2, 1] } as never, changeLogHashVersions.v4));
  });

  /*
    W3.73 (`BA-clog-09`): the envelope a row was written under is stated by the
    row, and the two envelopes are not interchangeable — otherwise a v1 row could
    be re-attributed and still verify, which is the defect this package closes.
  */
  describe('actor snapshot (v2)', () => {
    const snapshot = {
      actorType: 'user',
      actorSubject: 'user-1',
      actorLabel: 'Amra Hodžić',
    } as const;

    it.each<[string, Partial<ChangeLogHashInput>]>([
      ['actor type', { actorType: 'system' }],
      ['actor subject', { actorSubject: 'user-2' }],
      ['actor label', { actorLabel: 'Neko Drugi' }],
    ])('changes when the %s changes', (_label, overrides) => {
      expect(computeChangeLogHash(baseInput({ ...snapshot, ...overrides }))).not.toBe(
        computeChangeLogHash(baseInput(snapshot)),
      );
    });

    it('commits to the correlation ids in v3 (W3.78)', () => {
      const correlated = { ...snapshot, requestId: 'req-1', causationId: 'change-7', idempotencyKey: 'op-9' };
      expect(computeChangeLogHash(baseInput(correlated))).not.toBe(
        computeChangeLogHash(baseInput(snapshot)),
      );
      // Each one on its own changes the hash: they are separate claims, not a blob.
      for (const key of ['requestId', 'causationId', 'idempotencyKey'] as const) {
        expect(computeChangeLogHash(baseInput({ ...snapshot, [key]: 'x-1' }))).not.toBe(
          computeChangeLogHash(baseInput(snapshot)),
        );
      }
      // The same values hash the same, whatever order a caller names them in.
      expect(
        computeChangeLogHash(
          baseInput({ ...snapshot, requestId: 'req-1', causationId: 'change-7' }),
        ),
      ).toBe(
        computeChangeLogHash(
          baseInput({ ...snapshot, causationId: 'change-7', requestId: 'req-1' }),
        ),
      );
    });

    it('is the default envelope for new rows', () => {
      /* W3.81 (`BA-clog-17`): the default is what the writer writes now — v4, which
         keeps the v3 envelope and changes the diff digest rule to code-point order.
         v1–v3 remain checkable, not default. */
      expect(computeChangeLogHash(baseInput(snapshot))).toBe(
        computeChangeLogHash(baseInput(snapshot), changeLogHashVersions.v4),
      );
      // The two rules disagree only where collation and code points disagree — that
      // is the whole point of the version bump (`canonical-json-order.spec.ts`).
      // Case is where the two rules always disagree: collation sorts `a` before `Z`
      // (primary level ignores case), code points sort `Z` (90) before `a` (97).
      const disputed = { Z: 1, a: 2 } as never;
      expect(computeChangeLogDiffDigest(disputed, changeLogHashVersions.v4)).not.toBe(
        computeChangeLogDiffDigest(disputed, changeLogHashVersions.v3),
      );
      expect(computeChangeLogHash(baseInput(snapshot))).not.toBe(
        computeChangeLogHash(baseInput(snapshot), changeLogHashVersions.v2),
      );
      expect(computeChangeLogHash(baseInput(snapshot))).not.toBe(
        computeChangeLogHash(baseInput(snapshot), changeLogHashVersions.v1),
      );
    });

    it('leaves the v1 envelope untouched by the snapshot', () => {
      // A row written before W3.73 has no snapshot; re-hashing it must not depend
      // on columns that did not exist when it was written.
      expect(
        computeChangeLogHash(baseInput({ actorLabel: 'Amra Hodžić' }), changeLogHashVersions.v1),
      ).toBe(computeChangeLogHash(baseInput(), changeLogHashVersions.v1));
      expect(
        buildChangeLogHashPayload(changeLogHashVersions.v1, baseInput(snapshot)),
      ).not.toContain('actorLabel');
    });

    it('treats a missing label as a value, not as a missing key', () => {
      expect(
        computeChangeLogHash(baseInput({ ...snapshot, actorLabel: null })),
      ).not.toBe(computeChangeLogHash(baseInput({ ...snapshot, actorLabel: '' })));
    });
  });
});
