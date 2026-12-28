import { EventEmitter } from 'node:events';
import { Readable } from 'node:stream';
import type { Request, Response } from 'express';
import type { AuthenticatedHttpRequest } from '../authentication/authenticated-request';
import {
  AUTHENTICATED_PRINCIPAL_REQUEST_KEY,
  SESSION_ID_REQUEST_KEY,
} from '../authentication/authenticated-request';
import { SupportBundleController } from './support-bundle.controller';
import type { SupportBundleArchive } from './observability.types';
import { observabilityErrorCodes } from './observability.constants';
import { ObservabilityError } from './observability.error';

const requestId = '5f7d9c7a-50fc-4ee7-98ac-f03b5cf89e35';

function authenticatedRequest(overrides: Record<string, unknown> = {}) {
  return Object.assign(new EventEmitter(), {
    headers: {},
    [AUTHENTICATED_PRINCIPAL_REQUEST_KEY]: {
      subjectId: 'super-admin',
      email: 'admin@example.com',
      displayName: 'Admin',
      isLocalOnly: true,
    },
    [SESSION_ID_REQUEST_KEY]: 'session-1',
    ...overrides,
  }) as unknown as AuthenticatedHttpRequest & Request;
}

describe('SupportBundleController approved-download lifecycle', () => {
  it('aborts generation when the client disconnects before the response starts', async () => {
    const request = authenticatedRequest();
    const response = Object.assign(new EventEmitter(), {
      writableEnded: false,
    }) as unknown as Response;
    const downloadApprovedExport = jest.fn(
      (input: { readonly signal?: AbortSignal }) =>
        new Promise<SupportBundleArchive>((_resolve, reject) => {
          input.signal?.addEventListener(
            'abort',
            () => reject(input.signal?.reason),
            { once: true },
          );
        }),
    );
    const controller = new SupportBundleController({ downloadApprovedExport } as never);

    const download = controller.download(request, requestId, response);
    expect(downloadApprovedExport).toHaveBeenCalledTimes(1);
    const input = downloadApprovedExport.mock.calls[0]?.[0];
    expect(input).toMatchObject({
      requestId,
      actorUserId: 'super-admin',
      sessionId: 'session-1',
    });
    const signal = input?.signal;
    expect(signal).toBeDefined();

    response.emit('close');

    await expect(download).rejects.toThrow('Support bundle download was disconnected');
    expect(signal?.aborted).toBe(true);
  });

  it('returns a neutral rate-limit response with Retry-After', async () => {
    const request = authenticatedRequest();
    const response = Object.assign(new EventEmitter(), {
      writableEnded: false,
      headersSent: false,
      setHeader: jest.fn(),
    }) as unknown as Response;
    const downloadApprovedExport = jest
      .fn()
      .mockRejectedValue(
        new ObservabilityError(observabilityErrorCodes.rateLimited, 90),
      );
    const controller = new SupportBundleController({ downloadApprovedExport } as never);

    await expect(
      controller.download(request, requestId, response),
    ).rejects.toMatchObject({
      status: 429,
      response: expect.objectContaining({
        code: observabilityErrorCodes.rateLimited,
        details: { retryAfterSeconds: 90 },
      }),
    });
    expect(response.setHeader).toHaveBeenCalledWith('Cache-Control', 'no-store');
    expect(response.setHeader).toHaveBeenCalledWith('Retry-After', '90');
  });

  it('returns a StreamableFile backed by an approved archive and cleans it on finish', async () => {
    const archiveStream = Readable.from(['zip bytes']);
    const cleanup = jest.fn().mockResolvedValue(undefined);
    const archive: SupportBundleArchive = {
      fileName: 'support-bundle-test.zip',
      contentType: 'application/zip',
      stream: archiveStream,
      cleanup,
    };
    const request = authenticatedRequest({
      headers: { 'x-step-up-code': '  123456  ' },
    });
    const response = Object.assign(new EventEmitter(), {
      writableEnded: false,
    }) as unknown as Response;
    const downloadApprovedExport = jest.fn().mockResolvedValue(archive);
    const controller = new SupportBundleController({ downloadApprovedExport } as never);

    const download = await controller.download(request, requestId, response);

    expect(downloadApprovedExport).toHaveBeenCalledWith(
      expect.objectContaining({
        requestId,
        actorUserId: 'super-admin',
        sessionId: 'session-1',
        code: '123456',
        signal: expect.any(AbortSignal),
      }),
    );
    expect(download.getStream()).toBe(archiveStream);
    expect(download.getHeaders()).toEqual(
      expect.objectContaining({
        type: 'application/zip',
        disposition: 'attachment; filename="support-bundle-test.zip"',
      }),
    );
    response.emit('finish');
    await Promise.resolve();
    expect(cleanup).toHaveBeenCalledTimes(1);
  });
});
