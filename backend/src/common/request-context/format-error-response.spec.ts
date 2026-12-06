import { BadRequestException, ConflictException, ForbiddenException } from '@nestjs/common';
import { resolveExceptionHttpStatus, toStandardErrorResponse } from './format-error-response';

describe('toStandardErrorResponse', () => {
  it('keeps existing code and message and adds requestId at the top level', () => {
    const body = toStandardErrorResponse(
      new ForbiddenException({
        code: 'FORBIDDEN',
        message: 'Authorization failed',
      }),
      'req-123',
    );
    expect(body).toEqual({
      code: 'FORBIDDEN',
      message: 'Authorization failed',
      details: {},
      requestId: 'req-123',
    });
  });

  it('maps validation arrays into details without dropping code/message contract', () => {
    const body = toStandardErrorResponse(
      new BadRequestException({
        message: ['format must be csv or json'],
        error: 'Bad Request',
        statusCode: 400,
      }),
      'req-456',
    );
    expect(body.code).toBe('VALIDATION');
    expect(body.message).toBe('Validation failed');
    expect(body.details).toEqual({ messages: ['format must be csv or json'] });
    expect(body.requestId).toBe('req-456');
  });

  it('keeps a list of validation issues instead of dropping it (E2E run 44999494543)', () => {
    // `ConfigVersioningError` and `NotificationPreferencesError` carry their reasons
    // as an array. It used to be dropped, so an activation/rollback refusal answered
    // `CONFIG_VALIDATION_FAILED` with `details: {}` and no reason at all.
    const issues = [
      { code: 'ROUTING_UNCOVERED', path: 'routing.coverage.ou-1.svc-9', message: 'ROUTING_UNCOVERED' },
    ];
    const body = toStandardErrorResponse(
      new BadRequestException({
        code: 'CONFIG_VALIDATION_FAILED',
        message: 'Config version validation failed',
        details: issues,
      }),
      'req-issues',
    );
    expect(body.code).toBe('CONFIG_VALIDATION_FAILED');
    expect(body.details).toEqual({ issues });
    expect(body.requestId).toBe('req-issues');
  });

  it('keeps record details and the validation messages side by side', () => {
    const body = toStandardErrorResponse(
      new BadRequestException({
        message: ['format must be csv or json'],
        details: { fields: ['format'] },
      }),
      'req-both',
    );
    expect(body.details).toEqual({ fields: ['format'], messages: ['format must be csv or json'] });
  });

  it('carries the structured context of a refusal into details (daily CI 47628140588)', () => {
    // `CONFIG_SNAPSHOT_CORRUPTED` answered `details: {}` during the outage window of
    // 2026-12-06, so the run recorded "the snapshot does not match its hash" and
    // nothing about *which* version or *which* hashes disagreed. `context` existed and
    // was dropped by the envelope; the answer now keeps it under `details.context`.
    const body = toStandardErrorResponse(
      new ConflictException({
        code: 'CONFIG_SNAPSHOT_CORRUPTED',
        message: 'The stored configuration snapshot does not match its recorded hash',
        context: {
          version: 41,
          expectedHash: 'a'.repeat(64),
          actualHash: 'b'.repeat(64),
          expectedBytes: 2048,
          actualBytes: 2049,
        },
      }),
      'req-context',
    );
    expect(body.code).toBe('CONFIG_SNAPSHOT_CORRUPTED');
    expect(body.details).toEqual({
      context: {
        version: 41,
        expectedHash: 'a'.repeat(64),
        actualHash: 'b'.repeat(64),
        expectedBytes: 2048,
        actualBytes: 2049,
      },
    });
  });

  it('keeps details and context side by side, and ignores a non-record context', () => {
    const withBoth = toStandardErrorResponse(
      new ConflictException({
        code: 'CONFIG_STALE',
        message: 'The version is stale',
        details: { issues: [{ code: 'STALE' }] },
        context: { expectedStatus: 'DRAFT', actualStatus: 'ACTIVE' },
      }),
      'req-both-context',
    );
    expect(withBoth.details).toEqual({
      issues: [{ code: 'STALE' }],
      context: { expectedStatus: 'DRAFT', actualStatus: 'ACTIVE' },
    });
    // A list or an empty record adds nothing: no `context: []`, no `context: {}`.
    for (const context of [[{ code: 'X' }], {}, null]) {
      const body = toStandardErrorResponse(
        new ConflictException({ code: 'CONFIG_STALE', message: 'stale', context }),
        'req-empty-context',
      );
      expect(body.details).toEqual({});
    }
  });

  it('hides unknown errors behind INTERNAL_ERROR', () => {
    expect(toStandardErrorResponse(new Error('secret stack'), 'req-789')).toEqual({
      code: 'INTERNAL_ERROR',
      message: 'Internal server error',
      details: {},
      requestId: 'req-789',
    });
  });

  it('maps Prisma foreign-key restriction errors to a safe 409 RESOURCE_IN_USE response', () => {
    const prismaForeignKeyError = {
      code: 'P2003',
      message: 'Foreign key constraint failed on the field: `asset_organizationalUnitId_fkey`',
      meta: { field_name: 'asset_organizationalUnitId_fkey' },
    };
    expect(resolveExceptionHttpStatus(prismaForeignKeyError)).toBe(409);
    expect(toStandardErrorResponse(prismaForeignKeyError, 'req-fk')).toEqual({
      code: 'RESOURCE_IN_USE',
      message: 'The resource is still referenced and cannot be deleted',
      details: {},
      requestId: 'req-fk',
    });
  });

  it('Paket 4.1: maps body-parser errors to 413/400 instead of 500', () => {
    const tooLarge = Object.assign(new Error('request entity too large'), { type: 'entity.too.large', status: 413 });
    expect(resolveExceptionHttpStatus(tooLarge)).toBe(413);
    expect(toStandardErrorResponse(tooLarge, 'r1')).toMatchObject({ code: 'PAYLOAD_TOO_LARGE', requestId: 'r1' });
    const badJson = Object.assign(new Error('Unexpected token'), { type: 'entity.parse.failed', status: 400 });
    expect(resolveExceptionHttpStatus(badJson)).toBe(400);
    expect(toStandardErrorResponse(badJson, 'r2').code).toBe('INVALID_JSON');
    expect(resolveExceptionHttpStatus(new Error('boom'))).toBe(500);
  });
});
