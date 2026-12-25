import { EventEmitter } from 'node:events';
import { Readable } from 'node:stream';
import type { Request, Response } from 'express';
import type { AuthenticatedHttpRequest } from '../authentication/authenticated-request';
import { AUTHENTICATED_PRINCIPAL_REQUEST_KEY } from '../authentication/authenticated-request';
import { SupportBundleController } from './support-bundle.controller';
import type { SupportBundleArchive } from './observability.types';
import { observabilityErrorCodes } from './observability.constants';
import { ObservabilityError } from './observability.error';

describe('SupportBundleController download lifecycle', () => {
  it('aborts generation when the client disconnects before the response starts', async () => {
    const request = Object.assign(new EventEmitter(), {
      headers: {},
      [AUTHENTICATED_PRINCIPAL_REQUEST_KEY]: {
        subjectId: 'super-admin',
        email: 'admin@example.com',
        displayName: 'Admin',
        isLocalOnly: true,
      },
    }) as unknown as AuthenticatedHttpRequest & Request;
    const response = Object.assign(new EventEmitter(), {
      writableEnded: false,
    }) as unknown as Response;
    const createArchive = jest.fn(
      (input: { readonly signal?: AbortSignal }) =>
        new Promise<SupportBundleArchive>((_resolve, reject) => {
          input.signal?.addEventListener(
            'abort',
            () => reject(input.signal?.reason),
            { once: true },
          );
        }),
    );
    const controller = new SupportBundleController({ createArchive } as never);

    const download = controller.download(request, response);
    expect(createArchive).toHaveBeenCalledTimes(1);
    const signal = createArchive.mock.calls[0]?.[0].signal;
    expect(signal).toBeDefined();

    response.emit('close');

    await expect(download).rejects.toThrow('Support bundle download was disconnected');
    expect(signal?.aborted).toBe(true);
  });

  it('returns a neutral rate-limit response with Retry-After', async () => {
    const request = Object.assign(new EventEmitter(), {
      headers: {},
      [AUTHENTICATED_PRINCIPAL_REQUEST_KEY]: {
        subjectId: 'super-admin',
        email: 'admin@example.com',
        displayName: 'Admin',
        isLocalOnly: true,
      },
    }) as unknown as AuthenticatedHttpRequest & Request;
    const response = Object.assign(new EventEmitter(), {
      writableEnded: false,
      headersSent: false,
      setHeader: jest.fn(),
    }) as unknown as Response;
    const createArchive = jest
      .fn()
      .mockRejectedValue(
        new ObservabilityError(observabilityErrorCodes.rateLimited, 90),
      );
    const controller = new SupportBundleController({ createArchive } as never);

    await expect(controller.download(request, response)).rejects.toMatchObject({
      status: 429,
      response: expect.objectContaining({
        code: observabilityErrorCodes.rateLimited,
        details: { retryAfterSeconds: 90 },
      }),
    });
    expect(response.setHeader).toHaveBeenCalledWith('Cache-Control', 'no-store');
    expect(response.setHeader).toHaveBeenCalledWith('Retry-After', '90');
  });

  it('returns a StreamableFile backed by the archive stream', async () => {
    const archiveStream = Readable.from(['zip bytes']);
    const cleanup = jest.fn().mockResolvedValue(undefined);
    const archive: SupportBundleArchive = {
      fileName: 'support-bundle-test.zip',
      contentType: 'application/zip',
      stream: archiveStream,
      cleanup,
    };
    const request = Object.assign(new EventEmitter(), {
      headers: {},
      [AUTHENTICATED_PRINCIPAL_REQUEST_KEY]: {
        subjectId: 'super-admin',
        email: 'admin@example.com',
        displayName: 'Admin',
        isLocalOnly: true,
      },
    }) as unknown as AuthenticatedHttpRequest & Request;
    const response = Object.assign(new EventEmitter(), {
      writableEnded: false,
    }) as unknown as Response;
    const createArchive = jest.fn().mockResolvedValue(archive);
    const controller = new SupportBundleController({ createArchive } as never);

    const download = await controller.download(request, response);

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
