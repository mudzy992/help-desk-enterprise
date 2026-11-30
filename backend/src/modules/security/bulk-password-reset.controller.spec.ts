import { NotFoundException, UnauthorizedException } from '@nestjs/common';
import {
  AUTHENTICATED_PRINCIPAL_REQUEST_KEY,
  SESSION_ID_REQUEST_KEY,
} from '../authentication/authenticated-request';
import { BulkPasswordResetController } from './bulk-password-reset.controller';
import type {
  BulkPasswordResetOperation,
  BulkPasswordResetResult,
} from './bulk-password-reset.service';

/*
  W2.23 (`BA-security-02`): the transport half of "no false terminal success".

  A run that ends `PARTIAL` — at least one target not blocked, or a committed
  block whose accelerator is still pending — must not answer `200`. The body keeps
  the counters (so the admin sees *what* is outstanding), and the status line is
  `202`, which every HTTP client in this product already treats as a success for
  parsing purposes (`response.ok`).
*/

const complete: BulkPasswordResetResult = {
  eligibleUsers: 3,
  changedUsers: 2,
  revokedSessions: 4,
  failedUsers: 0,
  pendingUsers: 0,
  // W2.50 (`BA-security-06`): targets that left the eligible set are reported, not retried.
  skippedUsers: 0,
  status: 'COMPLETE',
  operationId: 'clw251bulkreset0000000001',
};

function createController(
  result: BulkPasswordResetResult,
  operations: { readonly operation?: jest.Mock; readonly recent?: jest.Mock } = {},
) {
  const execute = jest.fn(async () => result);
  const operation = operations.operation ?? jest.fn(async () => null);
  const recentOperations = operations.recent ?? jest.fn(async () => []);
  const controller = new BulkPasswordResetController({
    execute,
    operation,
    recentOperations,
  } as never);
  const response = { status: jest.fn() };
  // The guard chain attaches the caller under the shared request keys.
  const request = {
    [AUTHENTICATED_PRINCIPAL_REQUEST_KEY]: { subjectId: 'super-1' },
    [SESSION_ID_REQUEST_KEY]: 'session-1',
  } as never;
  return { controller, execute, operation, recentOperations, response, request };
}

describe('BulkPasswordResetController', () => {
  it('answers 200 (no status override) for a COMPLETE run and returns the counters', async () => {
    const { controller, execute, response, request } = createController(complete);

    const body = await controller.execute(request, { code: '123456' }, response);

    expect(body).toEqual(complete);
    expect(response.status).not.toHaveBeenCalled();
    expect(execute).toHaveBeenCalledWith(
      { subjectId: 'super-1', sessionId: 'session-1' },
      { code: '123456' },
    );
    // W2.51: the response names the durable operation, so a lost answer is still recoverable.
    expect(body.operationId).toBe('clw251bulkreset0000000001');
  });

  it('answers 202 for a PARTIAL run instead of a lazy 200', async () => {
    const partial: BulkPasswordResetResult = {
      ...complete,
      failedUsers: 1,
      pendingUsers: 2,
      status: 'PARTIAL',
    };
    const { controller, response, request } = createController(partial);

    const body = await controller.execute(request, {}, response);

    expect(response.status).toHaveBeenCalledWith(202);
    // The body still carries the per-target state a retry needs.
    expect(body).toMatchObject({ failedUsers: 1, pendingUsers: 2, status: 'PARTIAL' });
  });

  /*
    W2.51 (`BA-security-07`): the read side. A run's response can be lost; the manifest is then the
    only statement of what happened, so it is readable by id and as a list — and the payload carries
    hashes, statuses and attempt counts, never an account id or an address.
  */
  it('returns a PII-free operation view by id', async () => {
    const operation = {
      operationId: 'clw251bulkreset0000000001',
      status: 'PARTIAL',
      createdAt: new Date('2027-01-01T00:00:00Z'),
      completedAt: null,
      counts: { ...complete, status: 'PARTIAL' },
      targets: [
        { subjectHash: 'a'.repeat(64), status: 'BLOCKED', attempts: 1, lastError: null },
        { subjectHash: 'b'.repeat(64), status: 'FAILED', attempts: 2, lastError: 'BLOCK_FAILED' },
      ],
    } satisfies BulkPasswordResetOperation;
    const read = jest.fn(async () => operation);
    const { controller, operation: reader } = createController(complete, { operation: read });
    expect(reader).toBe(read);

    const body = await controller.operation('clw251bulkreset0000000001');

    expect(body).toEqual(operation);
    expect(read).toHaveBeenCalledWith('clw251bulkreset0000000001');
    const serialized = JSON.stringify(body);
    expect(serialized).not.toContain('@');
    expect(serialized).not.toContain('user-');
  });

  it('answers 404 for an operation that does not exist, with a code and no detail', async () => {
    const { controller } = createController(complete, { operation: jest.fn(async () => null) });

    await expect(controller.operation('operationthatdoesnotexist1')).rejects.toMatchObject({
      response: { code: 'BULK_RESET_OPERATION_NOT_FOUND' },
    });
  });

  it('answers 404 for a malformed id without touching the database', async () => {
    const read = jest.fn(async () => null);
    const { controller } = createController(complete, { operation: read });

    await expect(controller.operation(" ' OR 1=1 -- ")).rejects.toBeInstanceOf(NotFoundException);
    await expect(controller.operation('short')).rejects.toBeInstanceOf(NotFoundException);
    expect(read).not.toHaveBeenCalled();
  });

  it('lists recent operations newest-first, through the service', async () => {
    const listed = [
      { operationId: 'clw251bulkreset0000000002', status: 'RUNNING' as const, createdAt: new Date(), completedAt: null, counts: complete },
    ];
    const recent = jest.fn(async () => listed);
    const { controller } = createController(complete, { recent });

    await expect(controller.operations()).resolves.toEqual({ operations: listed });
    expect(recent).toHaveBeenCalledWith();
  });

  it('refuses a request without an authenticated principal before any work', async () => {
    const { controller, execute, response } = createController(complete);

    await expect(
      controller.execute({} as never, {}, response),
    ).rejects.toBeInstanceOf(UnauthorizedException);
    expect(execute).not.toHaveBeenCalled();
    expect(response.status).not.toHaveBeenCalled();
  });
});
