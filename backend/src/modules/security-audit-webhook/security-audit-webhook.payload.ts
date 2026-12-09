/*
  W3.46 (`BA-security-audit-webhook-08`): the export had one limit - 100 rows -
  and no contract about what was inside them.

  `AuditLog.metadata` is `Json`; the producer-side registry checks the top-level
  keys of every action, but the export read the column and serialized it
  unchanged. So one row written by an older producer, a migration or a bug could
  carry a token, an e-mail body or a megabyte of nested objects into the SIEM -
  and a payload that is too large or too deep would either bloat every retry or
  fail serialization inside the tick, which means a stuck stream, not a visible
  bad event.

  This module is the outbound contract, kept pure so each rule is a test:

  - **schema**: an action that is not in `auditActionSchemaRegistry` does not
    leave the system. The producer side already refuses such actions, so this is
    a backstop - and a backstop that quarantines visibly instead of guessing;
  - **allowlist**: a top-level metadata key outside the action's registered
    schema is dropped (counted), so a producer's mistake cannot widen the
    export surface silently;
  - **redaction**: a value under a key that *looks like* a secret (password,
    secret, token, api key, authorization, cookie, credential, private key, otp,
    session id, csrf) becomes `[REDACTED]` at **any** depth, allowlisted or not.
    This is the last line that keeps a credential from leaving the building even
    when it was written into the audit chain by mistake;
  - **budget**: an event above 8 KiB or nested deeper than 4 levels is
    **rejected**, and a batch stops before 512 KiB. Rejections are not skipped
    silently: the delivery writes the row into the quarantine (one row, same
    table as W3.22) with a code, and only then moves the cursor past it.

  Nothing here is a security boundary by itself - the producer-side registry and
  the audit chain are. It is the boundary of what the receiver is allowed to see.
*/

import { auditActionSchemaRegistry } from '../audit-log/audit-action-schema-registry';
import type { AuditWebhookRow } from './security-audit-webhook.batch';

export const securityAuditWebhookPayloadLimits = {
  /** One event (metadata included) must serialize below this. */
  maxEventBytes: 8 * 1024,
  /** Objects/arrays below the event root. `{ after: { x } }` is depth 2. */
  maxEventDepth: 4,
  /** One signed body must stay below this; the batch closes early instead. */
  maxBatchBytes: 512 * 1024,
} as const;

export const securityAuditWebhookPayloadRejectionCodes = {
  tooLarge: 'PAYLOAD_TOO_LARGE',
  tooDeep: 'PAYLOAD_TOO_DEEP',
  unknownAction: 'PAYLOAD_SCHEMA_UNKNOWN',
  unserializable: 'PAYLOAD_UNSERIALIZABLE',
} as const;

export type AuditWebhookPayloadRejectionCode =
  (typeof securityAuditWebhookPayloadRejectionCodes)[keyof typeof securityAuditWebhookPayloadRejectionCodes];

export type AuditWebhookOutboundEvent = {
  readonly id: string;
  readonly occurredAt: string;
  readonly action: string;
  readonly entityType: string;
  readonly entityId: string;
  readonly actorUserId: string | null;
  readonly requestId: string | null;
  readonly metadata: unknown;
};

export type AuditWebhookPreparedEvent =
  | {
      readonly ok: true;
      readonly event: AuditWebhookOutboundEvent;
      readonly bytes: number;
      /** Values replaced because their key looks like a secret. */
      readonly redactedKeys: number;
      /** Top-level keys dropped because the action schema does not allow them. */
      readonly droppedKeys: number;
    }
  | { readonly ok: false; readonly code: AuditWebhookPayloadRejectionCode };

export const auditWebhookRedactedValue = '[REDACTED]';

/** Normalized for matching: `apiKey`, `api_key` and `api-key` are one word. */
function normalizeKey(key: string): string {
  return key.toLowerCase().replace(/[^a-z0-9]/gu, '');
}

const sensitiveKeyPattern =
  /(pass(word|phrase)?|secret|token|apikey|authorization|cookie|credential|privatekey|otp|oneTimeCode|sessionid|csrf)/iu;

export function isSensitiveAuditWebhookKey(key: string): boolean {
  return sensitiveKeyPattern.test(normalizeKey(key));
}

type Walk = {
  value: unknown;
  redacted: number;
  depth: number;
  seen: WeakSet<object>;
};

type WalkResult = { ok: true; value: unknown } | { ok: false; code: AuditWebhookPayloadRejectionCode };

/**
 * Depth and redaction in one pass: an object deeper than the budget is rejected
 * before the expensive serialization, and every sensitive key it *did* reach is
 * already redacted. Arrays keep their shape - dropping an element would change
 * the meaning of a record, while a placeholder keeps it visible.
 */
function walk({ value, redacted, depth, seen }: Walk): WalkResult & { redacted: number } {
  if (value === null || typeof value !== 'object') return { ok: true, value, redacted };
  if (depth > securityAuditWebhookPayloadLimits.maxEventDepth) {
    return { ok: false, code: securityAuditWebhookPayloadRejectionCodes.tooDeep, redacted };
  }
  const container = value as object;
  if (seen.has(container)) {
    return { ok: false, code: securityAuditWebhookPayloadRejectionCodes.unserializable, redacted };
  }
  seen.add(container);
  try {
    if (Array.isArray(value)) {
      const out: unknown[] = [];
      for (const item of value) {
        const walked = walk({ value: item, redacted, depth: depth + 1, seen });
        if (!walked.ok) return walked;
        redacted = walked.redacted;
        out.push(walked.value);
      }
      return { ok: true, value: out, redacted };
    }
    if (value instanceof Date) return { ok: true, value: value.toISOString(), redacted };
    if (Object.getPrototypeOf(value) !== Object.prototype && Object.getPrototypeOf(value) !== null) {
      // A class instance is not JSON: exporting it would either throw mid-tick or
      // serialize to `{}` and hide the fact that something foreign got here.
      return { ok: false, code: securityAuditWebhookPayloadRejectionCodes.unserializable, redacted };
    }
    const out: Record<string, unknown> = {};
    for (const [key, item] of Object.entries(value as Record<string, unknown>)) {
      if (isSensitiveAuditWebhookKey(key) && item !== null && item !== undefined) {
        out[key] = auditWebhookRedactedValue;
        redacted += 1;
        continue;
      }
      const walked = walk({ value: item, redacted, depth: depth + 1, seen });
      if (!walked.ok) return walked;
      redacted = walked.redacted;
      out[key] = walked.value;
    }
    return { ok: true, value: out, redacted };
  } finally {
    seen.delete(container);
  }
}

function byteLength(value: string): number {
  return Buffer.byteLength(value, 'utf8');
}

/**
 * One row in, one outbound event (or a rejection code). The order of the checks
 * is the order of the reasons an operator reads: shape (action), depth, size.
 */
export function prepareAuditWebhookEvent(row: AuditWebhookRow): AuditWebhookPreparedEvent {
  const schema = auditActionSchemaRegistry[row.action];
  if (schema === undefined) {
    return { ok: false, code: securityAuditWebhookPayloadRejectionCodes.unknownAction };
  }

  const rawMetadata = row.metadata ?? null;
  if (rawMetadata !== null && typeof rawMetadata !== 'object') {
    // The column is `Json`; a scalar is a producer bug, not a value to forward.
    return { ok: false, code: securityAuditWebhookPayloadRejectionCodes.unserializable };
  }

  let metadata = rawMetadata;
  let droppedKeys = 0;
  if (rawMetadata !== null && !Array.isArray(rawMetadata)) {
    const allowed: Record<string, unknown> = {};
    for (const [key, item] of Object.entries(rawMetadata as Record<string, unknown>)) {
      if (!schema.allowedKeys.has(key)) {
        droppedKeys += 1;
        continue;
      }
      allowed[key] = item;
    }
    metadata = allowed;
  }

  const walked = walk({ value: metadata, redacted: 0, depth: 1, seen: new WeakSet<object>() });
  if (!walked.ok) return { ok: false, code: walked.code };

  const event: AuditWebhookOutboundEvent = {
    id: row.id,
    occurredAt: row.createdAt.toISOString(),
    action: row.action,
    entityType: row.entityType,
    entityId: row.entityId,
    actorUserId: row.actorUserId,
    requestId: row.requestId,
    metadata: walked.value,
  };
  const bytes = byteLength(JSON.stringify(event));
  if (bytes > securityAuditWebhookPayloadLimits.maxEventBytes) {
    return { ok: false, code: securityAuditWebhookPayloadRejectionCodes.tooLarge };
  }
  return { ok: true, event, bytes, redactedKeys: walked.redacted, droppedKeys };
}

export type AuditWebhookPreparedBatch = {
  /** Events that may leave, in row order - always a prefix of `rows`. */
  readonly events: readonly AuditWebhookOutboundEvent[];
  /** Rows those events belong to, same order - the caller advances the cursor over them. */
  readonly rows: readonly AuditWebhookRow[];
  /**
   * The first row that may **not** leave. It is always the row right after
   * `rows`, so the caller quarantines it and the next batch starts behind it.
   */
  readonly rejected: { readonly row: AuditWebhookRow; readonly code: AuditWebhookPayloadRejectionCode } | null;
  readonly redactedKeys: number;
  readonly droppedKeys: number;
  /** True when the batch closed because the next event would exceed the body budget. */
  readonly closedByBytes: boolean;
};

/**
 * Prepares the longest prefix of `rows` that fits one signed body. A rejection is
 * never silently skipped in the middle of a batch: the prefix is sent, the cursor
 * lands behind it, and the next iteration sees the rejected row at the head.
 */
export function prepareAuditWebhookBatch(
  rows: readonly AuditWebhookRow[],
): AuditWebhookPreparedBatch {
  const events: AuditWebhookOutboundEvent[] = [];
  const acceptedRows: AuditWebhookRow[] = [];
  let redactedKeys = 0;
  let droppedKeys = 0;
  let bytes = 0;

  for (const row of rows) {
    const prepared = prepareAuditWebhookEvent(row);
    if (!prepared.ok) {
      return {
        events,
        rows: acceptedRows,
        rejected: { row, code: prepared.code },
        redactedKeys,
        droppedKeys,
        closedByBytes: false,
      };
    }
    if (
      events.length > 0 &&
      bytes + prepared.bytes > securityAuditWebhookPayloadLimits.maxBatchBytes
    ) {
      return {
        events,
        rows: acceptedRows,
        rejected: null,
        redactedKeys,
        droppedKeys,
        closedByBytes: true,
      };
    }
    events.push(prepared.event);
    acceptedRows.push(row);
    bytes += prepared.bytes;
    redactedKeys += prepared.redactedKeys;
    droppedKeys += prepared.droppedKeys;
  }

  return { events, rows: acceptedRows, rejected: null, redactedKeys, droppedKeys, closedByBytes: false };
}
