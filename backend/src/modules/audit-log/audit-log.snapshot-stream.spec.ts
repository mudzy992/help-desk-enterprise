import { Readable } from 'node:stream';
import { AuditLogService } from './audit-log.service';
import {
  auditLogSnapshotMaxRecords,
  auditLogStreamPageSize,
} from './audit-log.constants';
import type { AuditLogRecord } from './audit-log.types';
import { toAuditLogExportRow } from './serialize-audit-log-export';

function createRecord(index: number): AuditLogRecord {
  return {
    id: `audit-${String(index).padStart(5, '0')}`,
    createdAt: new Date(Date.UTC(2026, 0, 1, 0, 0, index)),
    action: 'support_bundle.export',
    entityType: 'support_bundle',
    entityId: `request-${index}`,
    actorUserId: 'synthetic-admin',
    organizationalUnitId: null,
    requestId: `request-${index}`,
    previousHash: index === 0 ? null : `previous-${index - 1}`,
    hash: `hash-${index}`,
    metadata: { index },
  };
}

async function streamToString(stream: Readable): Promise<string> {
  const chunks: string[] = [];
  for await (const chunk of stream) {
    chunks.push(Buffer.isBuffer(chunk) ? chunk.toString('utf8') : String(chunk));
  }
  return chunks.join('');
}

describe('AuditLogService support-bundle snapshot stream', () => {
  it('emits the complete newest bounded snapshot in ordered database pages', async () => {
    const rows = Array.from(
      { length: auditLogSnapshotMaxRecords + 12 },
      (_, index) => createRecord(index),
    );
    const startIndex = rows.length - auditLogSnapshotMaxRecords;
    const start = rows[startIndex]!;
    const pageSizes: number[] = [];
    const repository = {
      findRecentSnapshotStart: jest.fn().mockResolvedValue({
        createdAt: start.createdAt,
        id: start.id,
      }),
      listRecentSnapshotPage: jest.fn(async (input: {
        readonly start: { readonly createdAt: Date; readonly id: string };
        readonly after: { readonly createdAt: Date; readonly id: string } | null;
        readonly take: number;
      }) => {
        pageSizes.push(input.take);
        return rows
          .filter((row) => {
            const afterStart =
              row.createdAt > input.start.createdAt ||
              (row.createdAt.getTime() === input.start.createdAt.getTime() &&
                row.id >= input.start.id);
            const afterCursor =
              input.after === null ||
              row.createdAt > input.after.createdAt ||
              (row.createdAt.getTime() === input.after.createdAt.getTime() &&
                row.id > input.after.id);
            return afterStart && afterCursor;
          })
          .slice(0, input.take);
      }),
    };
    const service = new AuditLogService(
      {} as never,
      repository as never,
      {} as never,
      {} as never,
    );

    const json = await streamToString(
      service.streamSnapshotExportJson({} as never),
    );
    const exported = JSON.parse(json) as readonly { readonly id: string }[];

    expect(exported).toHaveLength(auditLogSnapshotMaxRecords);
    expect(exported[0]?.id).toBe(rows[startIndex]?.id);
    expect(exported.at(-1)?.id).toBe(rows.at(-1)?.id);
    expect(exported).toEqual(
      rows.slice(startIndex).map((row) => ({
        ...toAuditLogExportRow(row),
        entityId: '[redacted]',
        actorUserId: '[redacted]',
        requestId: '[redacted]',
      })),
    );
    expect(Math.max(...pageSizes)).toBe(auditLogStreamPageSize);
    expect(pageSizes).toHaveLength(
      Math.ceil(auditLogSnapshotMaxRecords / auditLogStreamPageSize),
    );
    expect(repository.findRecentSnapshotStart).toHaveBeenCalledWith(
      auditLogSnapshotMaxRecords,
      expect.anything(),
    );
  });
});
