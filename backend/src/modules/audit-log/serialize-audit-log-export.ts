import { redactSensitiveExportValue } from '../../common/logging/sensitive-export-redaction';
import { canonicalizeJson } from '../change-log/canonicalize-json';
import type { JsonValue } from '../change-log/change-log.types';
import { auditLogExportColumns } from './audit-log.constants';
import type { AuditLogExportRow, AuditLogRecord } from './audit-log.types';

export function toAuditLogExportRow(record: AuditLogRecord): AuditLogExportRow {
  return {
    id: record.id,
    createdAt: record.createdAt.toISOString(),
    action: record.action,
    entityType: record.entityType,
    entityId: record.entityId,
    actorUserId: record.actorUserId,
    organizationalUnitId: record.organizationalUnitId,
    requestId: record.requestId,
    previousHash: record.previousHash,
    hash: record.hash,
    metadata: record.metadata,
  };
}

export function serializeAuditLogJsonRow(row: AuditLogExportRow): string {
  return serializeAuditLogJsonRowWithMetadataBytes(row).json;
}

/** Serialize one redacted JSON row and report the exact bytes occupied by its metadata value. */
export function serializeAuditLogJsonRowWithMetadataBytes(row: AuditLogExportRow): {
  readonly json: string;
  readonly metadataBytes: number;
} {
  const canonicalRow = canonicalizeExportRow(row);
  const metadataJson = JSON.stringify(canonicalRow.metadata);
  return {
    json: JSON.stringify(canonicalRow),
    metadataBytes: Buffer.byteLength(metadataJson),
  };
}

export function serializeAuditLogCsvHeader(): string {
  return `${auditLogExportColumns.join(',')}\n`;
}

export function serializeAuditLogCsvRow(row: AuditLogExportRow): string {
  const safeRow = canonicalizeExportRow(row);
  return `${auditLogExportColumns.map((column) => csvCell(safeRow[column])).join(',')}\n`;
}

export function serializeAuditLogJson(rows: readonly AuditLogExportRow[]): string {
  return `${JSON.stringify(rows.map(canonicalizeExportRow))}\n`;
}

export function serializeAuditLogCsv(rows: readonly AuditLogExportRow[]): string {
  return `${serializeAuditLogCsvHeader()}${rows.map(serializeAuditLogCsvRow).join('')}`;
}

function canonicalizeExportRow(row: AuditLogExportRow): AuditLogExportRow {
  // Redact the complete export row, not only metadata: actor/entity/OU/request
  // identifiers are privacy-bearing too. Keep the audit record id and chain
  // hashes intact so the export retains its structural references; persisted
  // rows and their hashes are never changed here.
  const redactedRow = redactSensitiveExportValue(row) as AuditLogExportRow;
  return {
    ...redactedRow,
    metadata:
      redactedRow.metadata === null ? null : (canonicalizeJson(redactedRow.metadata) as JsonValue),
  };
}

function csvCell(value: string | JsonValue | null): string {
  const text =
    value === null
      ? ''
      : typeof value === 'string'
        ? value
        : JSON.stringify(canonicalizeJson(value));
  if (!/[",\n]/.test(text)) {
    return text;
  }
  return `"${text.replaceAll('"', '""')}"`;
}
