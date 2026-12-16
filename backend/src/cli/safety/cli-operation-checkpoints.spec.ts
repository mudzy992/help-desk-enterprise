import { randomUUID } from 'node:crypto';
import { PrismaClient } from '../../generated/prisma/client';
import {
  CliOperationCheckpointError,
  claimCliOperation,
  cliOperationCheckpointLimits,
  validateCliOperationCounts,
  validateCliOperationCursor,
} from './cli-operation-checkpoints';

const claimInput = {
  operationId: randomUUID(),
  command: 'assets-import',
  commandVersion: 1,
  target: { environment: 'staging' as const, fingerprint: 'abcdef123456' },
  inputManifestDigest: 'a'.repeat(64),
  readCurrentStateManifest: async () => ({ imported: 0 }),
  audit: { mode: 'test-only' as const, operatorUserId: null, reason: 'W1.17 checkpoint test' },
};

describe('generic CLI operation checkpoint contract (W1.17, BA-xcut-25)', () => {
  it('requires a registered command version, target, input digest and live state reader before opening a transaction', async () => {
    const transaction = jest.fn();
    const client = { $transaction: transaction } as unknown as PrismaClient;

    await expect(claimCliOperation(client, { ...claimInput, commandVersion: 2 })).rejects.toMatchObject({
      code: 'CLI_CHECKPOINT_COMMAND_VERSION_MISMATCH',
    });
    await expect(claimCliOperation(client, { ...claimInput, target: { ...claimInput.target, fingerprint: 'not-a-target' } }))
      .rejects.toMatchObject({ code: 'CLI_CHECKPOINT_TARGET_INVALID' });
    await expect(claimCliOperation(client, { ...claimInput, inputManifestDigest: 'raw-input' }))
      .rejects.toMatchObject({ code: 'CLI_CHECKPOINT_INPUT_DIGEST_INVALID' });
    await expect(claimCliOperation(client, { ...claimInput, readCurrentStateManifest: undefined as never }))
      .rejects.toMatchObject({ code: 'CLI_CHECKPOINT_STATE_DIGEST_INVALID' });
    expect(transaction).not.toHaveBeenCalled();
  });

  it('rejects unregistered commands and malformed operation identifiers', async () => {
    const client = { $transaction: jest.fn() } as unknown as PrismaClient;
    await expect(claimCliOperation(client, { ...claimInput, command: 'invented-command' }))
      .rejects.toMatchObject({ code: 'CLI_CHECKPOINT_COMMAND_NOT_REGISTERED' });
    await expect(claimCliOperation(client, { ...claimInput, operationId: 'not-a-uuid' }))
      .rejects.toMatchObject({ code: 'CLI_CHECKPOINT_OPERATION_ID_INVALID' });
    expect(client.$transaction).not.toHaveBeenCalled();
  });

  it('keeps audit actor mode fail-closed and caps a lease below its transaction deadline', async () => {
    const client = { $transaction: jest.fn() } as unknown as PrismaClient;
    await expect(claimCliOperation(client, {
      ...claimInput,
      audit: { mode: 'test-only', operatorUserId: 'operator-1', reason: 'invalid test actor' },
    })).rejects.toMatchObject({ code: 'CLI_CHECKPOINT_AUDIT_CONTEXT_INVALID' });
    await expect(claimCliOperation(client, {
      ...claimInput,
      leaseDurationMs: 1_000,
      transactionTimeoutMs: 1_000,
    })).rejects.toMatchObject({ code: 'CLI_CHECKPOINT_LEASE_DURATION_INVALID' });
    expect(cliOperationCheckpointLimits.maxLeaseDurationMs).toBe(15 * 60 * 1_000);
  });

  it('accepts a small JSON keyset cursor but rejects sensitive keys and raw identifiers', () => {
    expect(validateCliOperationCursor({ page: 4, keyset: { lastId: 'asset-internal-8', includeArchived: false } }))
      .toEqual({ keyset: { includeArchived: false, lastId: 'asset-internal-8' }, page: 4 });
    expect(() => validateCliOperationCursor({ secret: 'not persisted' }))
      .toThrow(new CliOperationCheckpointError('CLI_CHECKPOINT_CURSOR_INVALID'));
    expect(() => validateCliOperationCursor({ contact: 'operator@example.invalid' }))
      .toThrow('CLI_CHECKPOINT_CURSOR_INVALID');
    expect(() => validateCliOperationCursor({ next: 'postgresql://user:pass@db.invalid/app' }))
      .toThrow('CLI_CHECKPOINT_CURSOR_INVALID');
  });

  it('bounds cursor JSON, depth and key counts and rejects non-JSON/cyclic objects', () => {
    expect(() => validateCliOperationCursor({ after: 'x'.repeat(300) })).toThrow('CLI_CHECKPOINT_CURSOR_INVALID');
    const tooLarge = { continuation: 'x'.repeat(cliOperationCheckpointLimits.maxCursorAndCountsBytes + 1) };
    expect(() => validateCliOperationCursor(tooLarge)).toThrow('CLI_CHECKPOINT_CURSOR_INVALID');
    const cyclic: Record<string, unknown> = {};
    cyclic.self = cyclic;
    expect(() => validateCliOperationCursor(cyclic)).toThrow('CLI_CHECKPOINT_CURSOR_INVALID');
    expect(() => validateCliOperationCursor(['not', 'an', 'object'])).toThrow('CLI_CHECKPOINT_CURSOR_INVALID');
  });

  it('stores only monotone safe aggregate counts', () => {
    expect(validateCliOperationCounts({ created: 3 }, { created: 2, updated: 1 })).toEqual({ created: 3, updated: 1 });
    expect(() => validateCliOperationCounts({ created: 1 }, { created: 2 })).toThrow('CLI_CHECKPOINT_COUNT_REGRESSION');
    expect(() => validateCliOperationCounts({ failed: -1 })).toThrow('CLI_CHECKPOINT_COUNTS_INVALID');
    expect(() => validateCliOperationCounts({ 'bad-key': 1 })).toThrow('CLI_CHECKPOINT_COUNTS_INVALID');
  });
});
