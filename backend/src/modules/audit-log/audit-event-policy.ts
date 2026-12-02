import { sanitizeRequestId } from '../../common/request-context/request-id.policy';
import { getRequestId } from '../../common/request-context/request-context.storage';
import { getAuditActionCompatibility, getAuditExtensionDefinition } from './audit-action-compatibility-registry';
import { getAuditActionSchema } from './audit-action-schema-registry';
import { getAuditScopePolicy } from './audit-action-scope-registry';
import { auditLogActions, auditLogEntityTypes } from './audit-log.constants';
import type { RecordAuditEntryInput } from './audit-log.types';

import {
  directIdentifierKeyPattern,
  pseudonymizedValue,
  redactedValue,
  secretKeyPattern,
} from '../../common/redaction/sensitive-value-policy';

const actionRegistry = new Set<string>(Object.values(auditLogActions));
const entityTypeRegistry = new Set<string>(Object.values(auditLogEntityTypes));
// W3.20 (`BA-clog-04`): the secret vocabulary is shared with the change log, so
// a key added for one cannot keep leaking through the other.
const secretKey = secretKeyPattern;
const directIdentifierKey = directIdentifierKeyPattern;
export const auditMetadataMaxBytes = 16 * 1024;
export const auditMetadataMaxDepth = 8;
export const auditMetadataMaxKeys = 128;
export const auditRedactedValue = redactedValue;
export const auditPseudonymizedValue = pseudonymizedValue;

export type AuditActorClass = 'human' | 'system';
export type PreparedAuditEntry = RecordAuditEntryInput & { readonly actionSchemaVersion: number };

type SanitizeState = { keys: number };

function sanitize(value: unknown, depth: number, state: SanitizeState): unknown {
  if (depth > auditMetadataMaxDepth) throw new Error('AUDIT_METADATA_DEPTH_EXCEEDED');
  if (Array.isArray(value)) return value.map((item) => sanitize(item, depth + 1, state));
  if (value !== null && typeof value === 'object') {
    return Object.fromEntries(Object.entries(value).map(([key, item]) => {
      state.keys += 1;
      if (state.keys > auditMetadataMaxKeys) throw new Error('AUDIT_METADATA_KEY_COUNT_EXCEEDED');
      if (secretKey.test(key)) return [key, auditRedactedValue];
      if (directIdentifierKey.test(key)) return [key, auditPseudonymizedValue];
      return [key, sanitize(item, depth + 1, state)];
    }));
  }
  return value;
}

export function prepareAuditEntry(input: RecordAuditEntryInput): PreparedAuditEntry {
  const coreAction = actionRegistry.has(input.action);
  const extension = coreAction ? undefined : getAuditExtensionDefinition(input.action);
  const actionSchema = coreAction ? getAuditActionSchema(input.action) : extension?.metadataSchema;
  const scopePolicy = coreAction ? getAuditScopePolicy(input.action) : extension?.scopePolicy;
  const compatibility = getAuditActionCompatibility(input.action);
  if (actionSchema === undefined || scopePolicy === undefined || compatibility === undefined) {
    throw new Error(`AUDIT_ACTION_NOT_REGISTERED:${input.action}`);
  }
  if (!entityTypeRegistry.has(input.entityType)) throw new Error(`AUDIT_ENTITY_TYPE_NOT_REGISTERED:${input.entityType}`);
  if (compatibility.schemaVersion !== actionSchema.version || !compatibility.entityTypes.has(input.entityType)) {
    throw new Error(`AUDIT_ACTION_ENTITY_SCHEMA_NOT_REGISTERED:${input.action}:${input.entityType}:${actionSchema.version}`);
  }
  if (scopePolicy === 'global' && input.organizationalUnitId != null) {
    throw new Error(`AUDIT_SCOPE_MUST_BE_GLOBAL:${input.action}`);
  }
  if (scopePolicy === 'entity' && input.organizationalUnitId == null) {
    throw new Error(`AUDIT_SCOPE_REQUIRED:${input.action}`);
  }
  if (input.metadata === null || typeof input.metadata !== 'object' || Array.isArray(input.metadata)) {
    throw new Error('AUDIT_METADATA_OBJECT_REQUIRED');
  }
  for (const key of Object.keys(input.metadata)) {
    if (!actionSchema.allowedKeys.has(key)) throw new Error(`AUDIT_METADATA_FIELD_NOT_ALLOWED:${input.action}:${key}`);
  }
  const metadata = sanitize(input.metadata, 0, { keys: 0 }) as RecordAuditEntryInput['metadata'];
  if (Buffer.byteLength(JSON.stringify(metadata), 'utf8') > auditMetadataMaxBytes) {
    throw new Error('AUDIT_METADATA_SIZE_EXCEEDED');
  }
  return {
    ...input,
    metadata,
    // W1.6 (`BA-xcut-18`): the request id is hash-bound, so it must already be
    // the sanitized value. A caller that passes something the policy rejects gets
    // `null` instead of a chain entry nobody can read back as a correlation id.
    requestId: sanitizeRequestId(input.requestId ?? getRequestId() ?? null),
    actionSchemaVersion: actionSchema.version,
  };
}

export function classifyAuditActor(actorUserId: string | null): AuditActorClass {
  return actorUserId === null ? 'system' : 'human';
}

export function getAuditRegistryInventory() {
  return Object.freeze({
    actions: Object.freeze([...actionRegistry].sort()),
    entityTypes: Object.freeze([...entityTypeRegistry].sort()),
    actorClasses: Object.freeze<AuditActorClass[]>(['human', 'system']),
  });
}
