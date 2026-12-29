import {
  toAuditLogExportRow,
  serializeAuditLogCsv,
  serializeAuditLogCsvRow,
  serializeAuditLogJson,
  serializeAuditLogJsonRow,
  serializeAuditLogJsonRowWithMetadataBytes,
} from './serialize-audit-log-export';
import type { AuditLogRecord } from './audit-log.types';

function record(metadata: AuditLogRecord['metadata']): AuditLogRecord {
  return {
    id: 'audit-1',
    action: 'audit.export',
    entityType: 'audit_log',
    entityId: 'ou-it',
    metadata,
    requestId: null,
    previousHash: '0'.repeat(64),
    hash: 'abc',
    actorUserId: 'admin-1',
    organizationalUnitId: 'ou-it',
    createdAt: new Date('2026-09-14T10:00:00.000Z'),
  };
}

describe('serializeAuditLogCsv', () => {
  it('emits a stable header and ISO createdAt order', () => {
    const row = toAuditLogExportRow(record({ format: 'csv' }));
    const csv = serializeAuditLogCsv([row]);
    expect(csv.split('\n')[0]).toBe(
      'id,createdAt,action,entityType,entityId,actorUserId,organizationalUnitId,requestId,previousHash,hash,metadata',
    );
    expect(csv).toContain('2026-09-14T10:00:00.000Z');
    expect(csv).toContain('"{""format"":""csv""}"');
  });

  it('reports exact metadata bytes from the same redacted JSON row that is streamed', () => {
    const row = toAuditLogExportRow(record({ email: 'a@example.test', status: 'accepted' }));
    const serialized = serializeAuditLogJsonRowWithMetadataBytes(row);
    const parsed = JSON.parse(serialized.json) as { readonly metadata: unknown };

    expect(serialized.json).toBe(serializeAuditLogJsonRow(row));
    expect(serialized.metadataBytes).toBe(Buffer.byteLength(JSON.stringify(parsed.metadata)!));
    expect(parsed.metadata).toEqual({ email: '[redacted]', status: 'accepted' });
  });

  it('redacts personal and confidential audit metadata for JSON and CSV before serialization', () => {
    const metadata = {
      email: 'audit-user@example.test',
      phoneNumber: '+387 61 123 456',
      actorUserId: 'audit-user-id-canary',
      authorization: 'Bearer audit-export-token-canary',
      payload: { body: 'audit-private-body-canary' },
      note: 'contact audit-note@example.test from 203.0.113.44',
      safeCount: 4,
    } as const;
    const auditRecord = record(metadata);
    const row = toAuditLogExportRow({
      ...auditRecord,
      entityId: 'audit-entity-id-canary',
      actorUserId: 'audit-actor-id-canary',
      organizationalUnitId: 'audit-ou-id-canary',
      requestId: 'audit-request-id-canary',
    });
    const formats = [
      serializeAuditLogJsonRow(row),
      serializeAuditLogJson([row]),
      serializeAuditLogCsvRow(row),
      serializeAuditLogCsv([row]),
    ];

    for (const output of formats) {
      for (const canary of [
        'audit-user@example.test',
        '+387 61 123 456',
        'audit-user-id-canary',
        'audit-export-token-canary',
        'audit-private-body-canary',
        'audit-note@example.test',
        '203.0.113.44',
        'audit-entity-id-canary',
        'audit-actor-id-canary',
        'audit-ou-id-canary',
        'audit-request-id-canary',
      ]) {
        expect(output).not.toContain(canary);
      }
    }
    const serializedRow = JSON.parse(formats[0]) as Record<string, unknown>;
    expect(serializedRow.entityId).toBe('[redacted]');
    expect(serializedRow.actorUserId).toBe('[redacted]');
    expect(serializedRow.organizationalUnitId).toBe('[redacted]');
    expect(serializedRow.requestId).toBe('[redacted]');
    expect(serializedRow.id).toBe('audit-1');
    expect(serializedRow.hash).toBe('abc');
    expect(formats[0]).toContain('"safeCount":4');
    expect(row.actorUserId).toBe('audit-actor-id-canary');
    expect(metadata.email).toBe('audit-user@example.test');
    expect(metadata.payload.body).toBe('audit-private-body-canary');
  });
});
