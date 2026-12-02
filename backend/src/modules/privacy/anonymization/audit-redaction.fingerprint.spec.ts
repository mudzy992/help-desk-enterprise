import { createHmac } from 'node:crypto';
import { redactAuditForSubject } from './audit-redaction';

/*
  W2.47 (`BA-users-09`). A deletion entry now names the subject only as a keyed fingerprint, so the
  erasure has to be able to find it that way — otherwise "audit stays useful" would be a claim
  nobody can test. The scrubber below replaces nothing: the row is selected and marked purely
  because it carries the fingerprint.
 */
describe('redactAuditForSubject — fingerprint lookup', () => {
  const fingerprint = createHmac('sha256', Buffer.from('w247-privacy-key', 'utf8'))
    .update('email:ana@example.com')
    .digest('hex');

  const scrubber = {
    identifiers: { displayName: 'Ana Anić', email: 'ana@example.com' },
    scrub: (text: string) => ({ text, count: 0 }),
    scrubJson: <T,>(value: T) => ({ value, count: 0 }),
  };

  function fakePrisma(rows: readonly Record<string, unknown>[]) {
    const queries: { text: string; values: unknown[] }[] = [];
    let served = false;
    const transaction = {
      $executeRaw: jest.fn().mockResolvedValue(1),
      $queryRaw: jest.fn((strings: TemplateStringsArray, ...values: unknown[]) => {
        queries.push({ text: strings.join('?'), values });
        if (served) return Promise.resolve([]);
        served = true;
        return Promise.resolve(rows);
      }),
      auditLog: {
        update: jest.fn(({ data }: { data: unknown }) => Promise.resolve(data)),
        // W3.15: a redacted row is rewritten through the chain pass, so the fake
        // serves the row once as the chain page and once as the anchor lookup.
        findMany: jest.fn().mockResolvedValue(
          rows.map((row) => ({
            createdAt: new Date('2026-12-03T09:00:00.000Z'),
            action: 'test.entry',
            entityType: 'ticket',
            entityId: String(row.entityId),
            actorUserId: row.actorUserId as string | null,
            requestId: null,
            organizationalUnitId: null,
            metadataDigest: null,
            hashAlgorithm: 'sha256',
            chainPartition: 'global',
            actionSchemaVersion: 1,
            redactedAt: null,
            previousHash: null,
            ...row,
          })),
        ),
        findFirst: jest.fn().mockResolvedValue(
          rows.length === 0 ? null : { id: String(rows[0].id), createdAt: new Date('2026-12-03T09:00:00.000Z') },
        ),
        create: jest.fn(({ data }: { data: unknown }) => Promise.resolve(data)),
      },
      auditChainEpoch: { create: jest.fn().mockResolvedValue({ id: 'epoch-1', sequence: 1 }) },
      auditChainEpochEntry: { createMany: jest.fn().mockResolvedValue({ count: 1 }) },
    };
    const prisma = {
      $transaction: jest.fn(async (callback: (client: unknown) => Promise<void>) => callback(transaction)),
    };
    return { prisma, transaction, queries };
  }

  it('passes the fingerprints into the scan instead of only the e-mail text', async () => {
    const { prisma, queries } = fakePrisma([]);
    await redactAuditForSubject(prisma as never, {
      userId: 'ckuser0000000000000000001',
      email: 'ana@example.com',
      ticketIds: [],
      scrubber,
      erasureId: 'erasure-1',
      actorUserId: null,
      fingerprints: [fingerprint],
    });
    expect(queries).toHaveLength(1);
    expect(queries[0].text).toContain('"metadata"::text LIKE ANY');
    expect(queries[0].values.flat()).toContain(`%${fingerprint}%`);
  });

  it('drops values that are not hex fingerprints before they reach the query', async () => {
    const { prisma, queries } = fakePrisma([]);
    await redactAuditForSubject(prisma as never, {
      userId: 'ckuser0000000000000000001',
      email: 'ana@example.com',
      ticketIds: [],
      scrubber,
      erasureId: 'erasure-1',
      actorUserId: null,
      fingerprints: ['not-a-fingerprint', '100%_wildcard'],
    });
    expect(queries[0].values.flat()).not.toContain('%not-a-fingerprint%');
    expect(queries[0].values.flat()).not.toContain('%100%_wildcard%');
    // Nothing valid left: the scan runs without the fingerprint clause at all.
    expect(queries[0].text).not.toContain('LIKE ANY');
  });

  it('marks a row that carries the fingerprint even though nothing was scrubbed', async () => {
    const row = {
      id: 'row-1',
      hash: 'a'.repeat(64),
      hashVersion: 2,
      metadata: {
        before: { isActive: true },
        subject: { fingerprint, scheme: 'hmac-sha256:privacy-tombstone:v2' },
        retention: { category: 'audit' },
      },
      // Neither the actor nor the entity is the erased user: only the fingerprint links the row.
      actorUserId: 'ckuser0000000000000000009',
      entityId: 'ckuser0000000000000000009',
    };
    const { prisma, transaction } = fakePrisma([row]);
    const result = await redactAuditForSubject(prisma as never, {
      userId: 'ckuser0000000000000000001',
      email: 'ana@example.com',
      ticketIds: [],
      scrubber,
      erasureId: 'erasure-1',
      actorUserId: null,
      fingerprints: [fingerprint],
    });
    expect(result.redacted).toBe(1);
    expect(transaction.auditLog.update).toHaveBeenCalledWith({
      where: { id: 'row-1' },
      data: { metadata: row.metadata, redactedAt: expect.any(Date) },
    });
    // The erasure still seals its work in the same chain.
    expect(transaction.auditLog.create).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({ action: 'audit.redacted', entityId: 'erasure-1' }),
      }),
    );
  });
});
