import { Logger } from '@nestjs/common';
import express from 'express';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { RequestIdMiddleware } from '../request-context/request-id.middleware';
import {
  normalizeGlobalHttpRateLimitIp,
  resolveGlobalHttpRateLimitClientIp,
  GlobalHttpRateLimitMiddleware,
} from './global-http-rate-limit.middleware';
import { mountGlobalHttpRateLimitIngress } from './global-http-rate-limit.bootstrap';
import {
  createGlobalHttpRateLimitUnavailableException,
  GlobalHttpRateLimiter,
} from './global-http-rate-limit';
import {
  defaultGlobalHttpRateLimitConfiguration,
  type GlobalHttpRateLimitConfiguration,
} from './global-http-rate-limit.configuration';

function configuration(): GlobalHttpRateLimitConfiguration {
  return {
    ...defaultGlobalHttpRateLimitConfiguration,
    requestsPerWindow: 2,
    windowSeconds: 60,
    keySecret: Buffer.from('middleware-http-test-key'),
  };
}

async function listen(application: express.Express): Promise<{
  readonly server: Server;
  readonly url: string;
}> {
  const server = createServer(application);
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', resolve);
  });
  const address = server.address() as AddressInfo | null;
  if (address === null || typeof address === 'string') {
    throw new Error('expected a TCP listen address');
  }
  return { server, url: `http://127.0.0.1:${address.port}` };
}

async function close(server: Server): Promise<void> {
  await new Promise<void>((resolve, reject) => {
    server.close((error) => (error ? reject(error) : resolve()));
  });
}

describe('GlobalHttpRateLimitMiddleware (W1.16, BA-xcut-22)', () => {
  it('normalizes IPv4-mapped and equivalent IPv6 source addresses', () => {
    expect(normalizeGlobalHttpRateLimitIp(' ::ffff:203.0.113.4 ')).toBe(
      '203.0.113.4',
    );
    expect(normalizeGlobalHttpRateLimitIp('::ffff:cb00:7104')).toBe(
      '203.0.113.4',
    );
    expect(normalizeGlobalHttpRateLimitIp('2001:0DB8:0:0:0:0:0:1')).toBe(
      '2001:db8::1',
    );
    expect(normalizeGlobalHttpRateLimitIp('not-an-ip')).toBeNull();
  });

  it('uses Express IP/socket and never trusts X-Forwarded-For itself', () => {
    expect(
      resolveGlobalHttpRateLimitClientIp({
        ip: '203.0.113.8',
        socket: { remoteAddress: '10.0.0.2' },
        headers: { 'x-forwarded-for': '203.0.113.99' },
      } as unknown as Parameters<typeof resolveGlobalHttpRateLimitClientIp>[0]),
    ).toBe('203.0.113.8');
    expect(
      resolveGlobalHttpRateLimitClientIp({
        ip: undefined,
        socket: { remoteAddress: '::ffff:203.0.113.9' },
      } as unknown as Parameters<typeof resolveGlobalHttpRateLimitClientIp>[0]),
    ).toBe('203.0.113.9');
  });

  it('uses the address Express selects from the configured trusted proxy chain', async () => {
    const application = express();
    application.set('trust proxy', 1);
    const consume = jest.fn(async (_ip: string) => ({ allowed: true }));
    const middleware = new GlobalHttpRateLimitMiddleware({
      consume,
    } as unknown as GlobalHttpRateLimiter);
    mountGlobalHttpRateLimitIngress(application, middleware);
    application.get('/probe', (_request, response) => response.status(204).end());

    const { server, url } = await listen(application);
    try {
      const result = await fetch(`${url}/probe`, {
        headers: { 'X-Forwarded-For': '198.51.100.42' },
      });
      expect(result.status).toBe(204);
      expect(consume).toHaveBeenCalledWith('198.51.100.42');
    } finally {
      await close(server);
    }
  });

  it('returns a standard 429 before JSON parsing or controller work', async () => {
    const dateNow = jest.spyOn(Date, 'now').mockReturnValue(0);
    const warning = jest
      .spyOn(Logger.prototype, 'warn')
      .mockImplementation(() => undefined);
    const application = express();
    const nextController = jest.fn((_request, response) => {
      response.status(201).json({ created: true });
    });
    const requestId = new RequestIdMiddleware();
    const limiter = new GlobalHttpRateLimiter(undefined, configuration());
    const middleware = new GlobalHttpRateLimitMiddleware(limiter);

    application.use((request, response, next) => {
      requestId.use(request, response, next);
    });
    mountGlobalHttpRateLimitIngress(application, middleware);
    // Deliberately after the limiter: the over-budget malformed JSON request
    // must receive 429 rather than being parsed/rejected with 400.
    application.use(express.json());
    application.post('/tickets', nextController);

    const { server, url } = await listen(application);
    try {
      const send = (body: string, requestIdValue: string) =>
        fetch(`${url}/tickets`, {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            'X-Request-Id': requestIdValue,
          },
          body,
        });
      const first = await send('{}', 'w116-first');
      const second = await send('{}', 'w116-second');
      const third = await send('{malformed', 'w116-third');

      expect(first.status).toBe(201);
      expect(second.status).toBe(201);
      expect(third.status).toBe(429);
      expect(third.headers.get('retry-after')).toBe('60');
      expect(third.headers.get('cache-control')).toBe('no-store');
      expect(third.headers.get('x-request-id')).toBe('w116-third');
      await expect(third.json()).resolves.toEqual({
        code: 'GLOBAL_HTTP_RATE_LIMITED',
        message: 'Too many requests, try again later',
        details: { retryAfterSeconds: 60 },
        requestId: 'w116-third',
      });
      expect(nextController).toHaveBeenCalledTimes(2);
    } finally {
      await close(server);
      dateNow.mockRestore();
      warning.mockRestore();
    }
  });

  it('returns the standard fail-closed 503 envelope if limiter processing fails', async () => {
    const application = express();
    const requestId = new RequestIdMiddleware();
    const consume = jest.fn(async (_ip: string) => {
      throw createGlobalHttpRateLimitUnavailableException();
    });
    const middleware = new GlobalHttpRateLimitMiddleware({
      consume,
    } as unknown as GlobalHttpRateLimiter);
    application.use((request, response, next) => {
      requestId.use(request, response, next);
    });
    mountGlobalHttpRateLimitIngress(application, middleware);
    application.get('/probe', (_request, response) => response.status(204).end());

    const { server, url } = await listen(application);
    try {
      const response = await fetch(`${url}/probe`, {
        headers: { 'X-Request-Id': 'w116-degraded' },
      });

      expect(response.status).toBe(503);
      expect(response.headers.get('retry-after')).toBe('30');
      expect(response.headers.get('cache-control')).toBe('no-store');
      expect(response.headers.get('x-request-id')).toBe('w116-degraded');
      await expect(response.json()).resolves.toMatchObject({
        code: 'GLOBAL_HTTP_RATE_LIMIT_UNAVAILABLE',
        details: { retryAfterSeconds: 30 },
        requestId: 'w116-degraded',
      });
    } finally {
      await close(server);
    }
  });

  it('limits CORS preflight requests before returning the normal 204 response', async () => {
    const dateNow = jest.spyOn(Date, 'now').mockReturnValue(0);
    const warning = jest
      .spyOn(Logger.prototype, 'warn')
      .mockImplementation(() => undefined);
    const application = express();
    const requestId = new RequestIdMiddleware();
    const limiter = new GlobalHttpRateLimiter(undefined, configuration());
    const middleware = new GlobalHttpRateLimitMiddleware(limiter);
    application.use((_request, response, next) => {
      response.setHeader('Access-Control-Allow-Origin', 'https://app.example.test');
      next();
    });
    application.use((request, response, next) => {
      requestId.use(request, response, next);
    });
    mountGlobalHttpRateLimitIngress(application, middleware);
    application.use(express.json());
    application.post('/tickets', (_request, response) => {
      response.status(201).json({ created: true });
    });

    const { server, url } = await listen(application);
    try {
      const preflight = await fetch(`${url}/tickets`, {
        method: 'OPTIONS',
        headers: {
          Origin: 'https://app.example.test',
          'Access-Control-Request-Method': 'POST',
        },
      });
      const firstRequest = await fetch(`${url}/tickets`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: '{}',
      });
      const secondRequest = await fetch(`${url}/tickets`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: '{}',
      });

      expect(preflight.status).toBe(204);
      expect(preflight.headers.get('access-control-allow-origin')).toBe(
        'https://app.example.test',
      );
      expect(firstRequest.status).toBe(201);
      expect(secondRequest.status).toBe(429);
    } finally {
      await close(server);
      dateNow.mockRestore();
      warning.mockRestore();
    }
  });
});
