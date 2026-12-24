import { prepareAuditEntry } from '../../modules/audit-log/audit-event-policy';
import { auditLogActions, auditLogEntityTypes } from '../../modules/audit-log/audit-log.constants';
import {
  CliOperatorError,
  buildCliCommandAuditEntry,
  resolveCliOperatorId,
  runCliCommandWithAudit,
  safeCliErrorMessage,
  type CliOperatorClient,
} from './cli-operator-audit';
import { computeCliManifestDigest } from './cli-manifest-digest';

type FindFirstArgs = Parameters<CliOperatorClient['user']['findFirst']>[0];

function clientReturning(row: Awaited<ReturnType<CliOperatorClient['user']['findFirst']>>): {
  client: CliOperatorClient;
  calls: FindFirstArgs[];
} {
  const calls: FindFirstArgs[] = [];
  return {
    calls,
    client: {
      user: {
        findFirst: async (args) => {
          calls.push(args);
          return row;
        },
      },
    },
  };
}

const privileged = (key: string) => ({ id: 'operator-1', userRoles: [{ role: { key } }] });

describe('CLI operator and its audit row (W1.5, BA-xcut-08)', () => {
  it('reports stable error names/codes without exposing arbitrary messages', () => {
    expect(safeCliErrorMessage(new Error('private connection string'))).toBe('CLI_ERROR');
    const nested = Object.assign(new Error('socket detail must stay hidden'), { code: 'ECONNREFUSED' });
    expect(safeCliErrorMessage(new Error('adapter failed', { cause: nested }))).toBe('ECONNREFUSED');
    expect(safeCliErrorMessage(new Error('CLI_DATABASE_TLS_REQUIRED'))).toBe('CLI_DATABASE_TLS_REQUIRED');
  });
  it('resolves an active, administrative operator and asks only for active, non-anonymized rows', async () => {
    const { client, calls } = clientReturning(privileged('ADMIN'));
    await expect(resolveCliOperatorId(client, 'Admin@Example.invalid')).resolves.toBe('operator-1');
    expect(calls[0]).toEqual({
      where: {
        email: { equals: 'Admin@Example.invalid', mode: 'insensitive' },
        isActive: true,
        anonymizedAt: null,
      },
      select: { id: true, userRoles: { select: { role: { select: { key: true } } } } },
    });
  });

  it('accepts a SuperAdmin as operator', async () => {
    const { client } = clientReturning(privileged('SUPER_ADMIN'));
    await expect(resolveCliOperatorId(client, 'root@example.invalid')).resolves.toBe('operator-1');
  });

  it('refuses an operator that does not exist and one that is not administrative', async () => {
    const missing = clientReturning(null);
    await expect(resolveCliOperatorId(missing.client, 'ghost@example.invalid')).rejects.toThrow(
      expect.objectContaining({ reason: 'CLI_OPERATOR_NOT_FOUND', exitCode: 2 }),
    );
    const agent = clientReturning(privileged('AGENT'));
    await expect(resolveCliOperatorId(agent.client, 'agent@example.invalid')).rejects.toBeInstanceOf(CliOperatorError);
    await expect(resolveCliOperatorId(agent.client, 'agent@example.invalid')).rejects.toThrow(
      expect.objectContaining({ reason: 'CLI_OPERATOR_NOT_PRIVILEGED' }),
    );
  });

  it('writes an audit row the canonical action/entity/scope contract accepts', () => {
    const entry = buildCliCommandAuditEntry({
      command: 'assets-seed-demo',
      target: { environment: 'staging', fingerprint: 'abcdef123456' },
      outcome: 'completed',
      reason: 'demo za prezentaciju',
      operatorUserId: 'operator-1',
      confirmation: 'assets-seed-demo@staging:abcdef123456',
      counts: { assets: 40, locations: 4, licenses: 4, contracts: 2, retainedAssets: 1 },
    });
    expect(entry).toMatchObject({
      action: 'cli.command.executed',
      entityType: 'cli_command',
      entityId: 'assets-seed-demo@staging:abcdef123456',
      actorUserId: 'operator-1',
      organizationalUnitId: null,
    });
    expect(entry.action).toBe(auditLogActions.cliCommandExecuted);
    expect(entry.entityType).toBe(auditLogEntityTypes.cliCommand);

    // The real registry decides, not this test: an unregistered key is refused.
    const prepared = prepareAuditEntry(entry);
    expect(prepared.actionSchemaVersion).toBe(2);
    expect(prepared.metadata).toMatchObject({
      command: 'assets-seed-demo',
      commandVersion: 1,
      environment: 'staging',
      mode: 'apply',
      outcome: 'completed',
      targetFingerprint: 'abcdef123456',
      counts: { assets: 40 },
    });
    expect((prepared.metadata as Record<string, unknown>).inputManifestDigest).toBeNull();
    expect((prepared.metadata as Record<string, unknown>).beforeManifestDigest).toBeNull();
    expect((prepared.metadata as Record<string, unknown>).afterManifestDigest).toBeNull();
    expect(() =>
      prepareAuditEntry({ ...entry, metadata: { ...(entry.metadata as object), unknownKey: true } as never }),
    ).toThrow('AUDIT_METADATA_FIELD_NOT_ALLOWED:cli.command.executed:unknownKey');
  });

  it('audits a resumable checkpoint with versioned target/input and aggregate cursor metadata', () => {
    const entry = buildCliCommandAuditEntry({
      command: 'assets-import',
      target: { environment: 'staging', fingerprint: 'abcdef123456' },
      outcome: 'checkpoint',
      reason: 'asset import checkpoint',
      operatorUserId: 'operator-1',
      operationId: 'c2a7bd48-5cd6-4c13-bcc1-67d5925f7d22',
      commandVersion: 1,
      inputManifestDigest: 'a'.repeat(64),
      beforeManifestDigest: 'b'.repeat(64),
      afterManifestDigest: 'c'.repeat(64),
      checkpointSequence: 2,
      checkpointCursor: 400,
      counts: { created: 380, updated: 17, failed: 3 },
    });
    const prepared = prepareAuditEntry(entry);
    expect(prepared.actionSchemaVersion).toBe(2);
    expect(prepared.requestId).toBe('c2a7bd48-5cd6-4c13-bcc1-67d5925f7d22');
    expect(prepared.metadata).toMatchObject({
      commandVersion: 1,
      inputManifestDigest: 'a'.repeat(64),
      beforeManifestDigest: 'b'.repeat(64),
      afterManifestDigest: 'c'.repeat(64),
      operationId: 'c2a7bd48-5cd6-4c13-bcc1-67d5925f7d22',
      outcome: 'checkpoint',
      checkpointSequence: 2,
      checkpointCursor: 400,
      counts: { created: 380, updated: 17, failed: 3 },
    });
    expect(() => buildCliCommandAuditEntry({
      command: 'assets-import',
      target: { environment: 'staging', fingerprint: 'abcdef123456' },
      outcome: 'checkpoint',
      reason: 'asset import checkpoint',
      operatorUserId: 'operator-1',
      operationId: 'c2a7bd48-5cd6-4c13-bcc1-67d5925f7d22',
      inputManifestDigest: 'a'.repeat(64),
      beforeManifestDigest: 'b'.repeat(64),
      afterManifestDigest: 'c'.repeat(64),
    })).toThrow('CLI_AUDIT_CHECKPOINT_SEQUENCE_INVALID');
  });

  it('records only canonical input and supplied output-manifest digests', async () => {
    const auditRows: Record<string, unknown>[] = [];
    const transaction = {
      $executeRaw: async (..._args: unknown[]) => 1,
      auditLog: {
        findFirst: async () => null,
        create: async (args: { readonly data: Record<string, unknown> }) => {
          auditRows.push(args.data);
          return args.data;
        },
      },
    };
    const client = {
      user: { findFirst: async () => privileged('ADMIN') },
      $transaction: async (work: (tx: typeof transaction) => Promise<void>) => work(transaction),
    } as never;
    const inputManifest = { sourceSha256: 'f'.repeat(64), format: 'workbook', rowCount: 400 };
    const inputManifestDigest = computeCliManifestDigest(inputManifest);
    const beforeManifestDigest = computeCliManifestDigest({ appliedRows: 0, state: 'before' });
    const afterManifestDigest = computeCliManifestDigest({ appliedRows: 400, state: 'after' });

    await expect(runCliCommandWithAudit(client, {
      command: 'assets-import',
      target: { environment: 'staging', fingerprint: 'abcdef123456' },
      reason: 'import manifest audit test',
      operatorEmail: 'admin@example.invalid',
      operationId: 'c2a7bd48-5cd6-4c13-bcc1-67d5925f7d22',
      inputManifest,
      summarize: () => ({ outcome: 'completed', beforeManifestDigest, afterManifestDigest, counts: { rows: 400 } }),
    }, async () => 'done')).resolves.toBe('done');

    expect(auditRows).toHaveLength(2);
    const started = auditRows[0];
    const completed = auditRows[1];
    if (started === undefined || completed === undefined) throw new Error('CLI_AUDIT_TEST_ROWS_MISSING');
    const startedMetadata = started.metadata as Record<string, unknown>;
    const completedMetadata = completed.metadata as Record<string, unknown>;
    expect(startedMetadata).toMatchObject({
      commandVersion: 1,
      operationId: 'c2a7bd48-5cd6-4c13-bcc1-67d5925f7d22',
      inputManifestDigest,
      beforeManifestDigest: null,
      afterManifestDigest: null,
    });
    expect(completedMetadata).toMatchObject({
      commandVersion: 1,
      operationId: 'c2a7bd48-5cd6-4c13-bcc1-67d5925f7d22',
      inputManifestDigest,
      beforeManifestDigest,
      afterManifestDigest,
      counts: { rows: 400 },
    });
    expect(JSON.stringify(auditRows)).not.toContain('sourceSha256');
    expect(JSON.stringify(auditRows)).not.toContain('workbook');
  });

  it('refuses a caller-supplied digest that does not match the supplied input manifest', async () => {
    await expect(runCliCommandWithAudit({} as never, {
      command: 'assets-import',
      target: { environment: 'staging', fingerprint: 'abcdef123456' },
      reason: 'import manifest audit test',
      inputManifest: { sourceSha256: 'f'.repeat(64) },
      inputManifestDigest: '0'.repeat(64),
    }, async () => 'unreachable')).rejects.toMatchObject({ code: 'CLI_AUDIT_INPUT_DIGEST_MISMATCH' });
  });

  it('leaves counts out of the `started` row instead of pretending the run finished', () => {
    const entry = buildCliCommandAuditEntry({
      command: 'assets-seed-demo',
      target: { environment: 'production', fingerprint: 'abcdef123456' },
      outcome: 'started',
      reason: 'demo za prezentaciju',
      operatorUserId: 'operator-1',
      confirmation: 'assets-seed-demo@production:abcdef123456',
    });
    expect(entry.metadata).not.toHaveProperty('counts');
    expect(prepareAuditEntry(entry).metadata).toMatchObject({ outcome: 'started', environment: 'production' });
  });
});
