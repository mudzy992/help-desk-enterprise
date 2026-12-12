import { readFileSync } from 'node:fs';
import { join } from 'node:path';

import { buildAuditWebhookStatus } from './security-audit-webhook.status-model';

/**
 * W3.86 (`BA-security-audit-webhook-11`): the counters must not have a ceiling.
 *
 * The finding: `sentTotal`, `failedTotal` and `droppedTotal` were Prisma `Int` /
 * PostgreSQL `INTEGER`, so the increment that keeps the audit trail honest could
 * end at 2 147 483 647 - with an error, not a wrap-around. Acceptance was three
 * things: the migration keeps the values, a large increment does not overflow, and
 * the status serialization stays stable.
 *
 * The first two are properties of the schema and the SQL, so they are checked
 * against the files themselves - the only place a future edit could quietly put
 * `Int` back.
 */
const counters = [
  'sentTotal',
  'failedTotal',
  'droppedTotal',
  'quarantinedTotal',
  'replayedTotal',
  'expiredTotal',
  'keyRotationsTotal',
  'rangeDigestEvents',
] as const;

const moduleDir = __dirname;
const schema = readFileSync(join(moduleDir, '../../../prisma/schema/ops.prisma'), 'utf8');
const migrationDir = join(moduleDir, '../../../prisma/migrations/20280117120000_w386_audit_webhook_bigint_counters');
const migration = readFileSync(join(migrationDir, 'migration.sql'), 'utf8');

const stateModel = (() => {
  const start = schema.indexOf('model SecurityAuditWebhookState {');
  expect(start).toBeGreaterThanOrEqual(0);
  const end = schema.indexOf('\n}', start);
  return schema.slice(start, end);
})();

describe('the state row stores its counters as BIGINT (W3.86)', () => {
  it.each(counters)('%s is BigInt, not Int', (name) => {
    const line = stateModel
      .split('\n')
      .find((row) => row.trim().startsWith(`${name} `) || row.trim().startsWith(`${name}\t`));
    expect(line).toBeDefined();
    expect(line).toContain('BigInt');
    expect(line).not.toMatch(/\bInt\b/);
  });

  it('the migration widens every counter with ALTER COLUMN … TYPE BIGINT', () => {
    for (const name of counters) {
      expect(migration).toContain(`ALTER COLUMN "${name}" TYPE BIGINT`);
    }
    // Widening is value-preserving and takes nothing away: no drop, no truncate.
    expect(migration).not.toMatch(/\bDROP\b/i);
    expect(migration).not.toMatch(/\bTRUNCATE\b/i);
    expect(migration).not.toContain('DEFAULT');
  });
});

describe('the status serializes cumulative counters exactly (W3.86)', () => {
  const now = new Date('2028-01-17T10:00:00.000Z');
  // 2^31 - 1 was the old ceiling; 2^53 - 1 is where a JSON number starts lying;
  // int8's own maximum is 9 223 372 036 854 775 807.
  const beyondOldCeiling = 2_147_483_648n;
  const beyondSafeInteger = 9_007_199_254_740_993n;
  const int8Max = 9_223_372_036_854_775_807n;

  it('keeps the exact digits past the old INTEGER ceiling and past 2^53', () => {
    const status = buildAuditWebhookStatus({
      enabled: true,
      now,
      state: {
        pendingSince: null,
        sentTotal: beyondOldCeiling,
        failedTotal: beyondSafeInteger,
        droppedTotal: int8Max,
        lastSuccessAt: now,
        lastErrorCode: null,
        quarantinedTotal: beyondSafeInteger,
        replayedTotal: 0n,
        expiredTotal: 0n,
      },
    });
    expect(status.sentTotal).toBe('2147483648');
    expect(status.failedTotal).toBe('9007199254740993');
    expect(status.droppedTotal).toBe('9223372036854775807');
    expect(status.quarantine.quarantinedTotal).toBe('9007199254740993');
  });

  it('is JSON-serializable: no BigInt reaches the wire, and nothing is rounded', () => {
    const status = buildAuditWebhookStatus({
      enabled: true,
      now,
      state: {
        pendingSince: null,
        sentTotal: int8Max,
        failedTotal: 0n,
        droppedTotal: 0n,
        lastSuccessAt: null,
        lastErrorCode: null,
        quarantinedTotal: 0n,
        replayedTotal: 0n,
        expiredTotal: 0n,
      },
    });
    const wire = JSON.stringify(status);
    expect(() => JSON.parse(wire)).not.toThrow();
    expect(wire).toContain('"sentTotal":"9223372036854775807"');
    // A JSON number would have rounded it to …5808; the string did not.
    expect(wire).not.toContain('9223372036854775808');
    expect(JSON.parse(wire).sentTotal).toBe('9223372036854775807');
  });

  it('a fresh row still reads as "0", not as null or NaN', () => {
    const status = buildAuditWebhookStatus({ enabled: true, now, state: null });
    expect(status.sentTotal).toBe('0');
    expect(status.quarantine.replayedTotal).toBe('0');
    expect(status.key.rotations).toBe('0');
  });
});
