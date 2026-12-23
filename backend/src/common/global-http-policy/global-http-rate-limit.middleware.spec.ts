import { Logger } from '@nestjs/common';
import express from 'express';
import { createServer, request as httpRequest, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { RequestIdMiddleware } from '../request-context/request-id.middleware';
import {
  applyApiHttpServerResourceBudget,
  type BudgetedHttpServer,
} from '../request-context/http-server-resource-budget';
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
import {
  healthRequestHasBody,
  isHealthRouteMethodAllowed,
  isHealthRoutePath,
} from './health-route-ingress';

function configuration(
  overrides: Partial<GlobalHttpRateLimitConfiguration> = {},
): GlobalHttpRateLimitConfiguration {
  return {
    ...defaultGlobalHttpRateLimitConfiguration,
    requestsPerWindow: 2,
    windowSeconds: 60,
    keySecret: Buffer.from('middleware-http-test-key'),
    ...overrides,
  };
}

async function listen(application: express.Express): Promise<{
  readonly server: Server;
  readonly url: string;
}> {
  const server = createServer(application);
  applyApiHttpServerResourceBudget(server as BudgetedHttpServer);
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

async function getWithBody(url: string, body: string): Promise<Response> {
  const target = new URL(url);
  return new Promise((resolve, reject) => {
    const request = httpRequest(
      target,
      {
        method: 'GET',
        headers: {
          'Content-Type': 'application/json',
          'Content-Length': String(Buffer.byteLength(body)),
        },
      },
      (response) => {
        const chunks: Buffer[] = [];
        response.on('data', (chunk: Buffer) => chunks.push(chunk));
        response.on('error', reject);
        response.on('end', () => {
          resolve(new Response(Buffer.concat(chunks), {
            status: response.statusCode ?? 0,
            headers: response.headers as HeadersInit,
          }));
        });
      },
    );
    request.on('error', reject);
    request.end(body);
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

  it.each([
    ['/health', true],
    ['/HEALTH', true],
    ['/health/', true],
    ['/health/ready', true],
    ['/Health/READY?probe=1', true],
    ['/health/e2e-target?probe=1', true],
    ['/healthcheck', false],
    ['/HEALTHCHECK', false],
    ['/api/health', false],
  ])('classifies the protected health-route boundary %s', (path, expected) => {
    expect(isHealthRoutePath(path)).toBe(expected);
  });

  it('applies the stricter health bucket to mixed-case paths accepted by Express routing', async () => {
    const dateNow = jest.spyOn(Date, 'now').mockReturnValue(0);
    const warning = jest
      .spyOn(Logger.prototype, 'warn')
      .mockImplementation(() => undefined);
    const application = express();
    const limiter = new GlobalHttpRateLimiter(
      undefined,
      configuration({ requestsPerWindow: 100, healthRequestsPerWindow: 1 }),
    );
    const middleware = new GlobalHttpRateLimitMiddleware(limiter);
    const handler = jest.fn((_request, response) => response.status(200).end());
    mountGlobalHttpRateLimitIngress(application, middleware);
    application.get('/health', handler);

    const { server, url } = await listen(application);
    try {
      const mixedCase = await fetch(`${url}/HEALTH`);
      const canonical = await fetch(`${url}/health`);

      expect(mixedCase.status).toBe(200);
      expect(canonical.status).toBe(429);
      expect(handler).toHaveBeenCalledTimes(1);
    } finally {
      await close(server);
      dateNow.mockRestore();
      warning.mockRestore();
    }
  });

  it('admits only read-only health methods and rejects any declared or streamed body', () => {
    expect(isHealthRouteMethodAllowed('GET', {})).toBe(true);
    expect(isHealthRouteMethodAllowed('HEAD', {})).toBe(true);
    expect(isHealthRouteMethodAllowed('OPTIONS', {
      'access-control-request-method': 'GET',
    })).toBe(true);
    expect(isHealthRouteMethodAllowed('OPTIONS', {
      'access-control-request-method': 'head',
    })).toBe(true);
    expect(isHealthRouteMethodAllowed('OPTIONS', {
      'access-control-request-method': 'POST',
    })).toBe(false);
    expect(isHealthRouteMethodAllowed('OPTIONS', {})).toBe(false);
    expect(isHealthRouteMethodAllowed('POST', {})).toBe(false);
    expect(healthRequestHasBody({})).toBe(false);
    expect(healthRequestHasBody({ 'content-length': '0' })).toBe(false);
    expect(healthRequestHasBody({ 'content-length': '0000' })).toBe(false);
    expect(healthRequestHasBody({ 'content-length': '1' })).toBe(true);
    expect(healthRequestHasBody({ 'content-length': '0.0' })).toBe(true);
    expect(healthRequestHasBody({ 'content-length': '+0' })).toBe(true);
    expect(healthRequestHasBody({ 'content-length': 'invalid' })).toBe(true);
    expect(healthRequestHasBody({ 'transfer-encoding': 'chunked' })).toBe(true);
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

  it('applies the tighter shared health budget and rejects methods/bodies before parsing', async () => {
    const dateNow = jest.spyOn(Date, 'now').mockReturnValue(0);
    const warning = jest
      .spyOn(Logger.prototype, 'warn')
      .mockImplementation(() => undefined);
    const application = express();
    const requestId = new RequestIdMiddleware();
    const limiter = new GlobalHttpRateLimiter(
      undefined,
      configuration({ requestsPerWindow: 100, healthRequestsPerWindow: 7 }),
    );
    const middleware = new GlobalHttpRateLimitMiddleware(limiter);
    const healthHandler = jest.fn((_request, response) => {
      response.status(200).json({ status: 'ok' });
    });
    application.use((request, response, next) => {
      requestId.use(request, response, next);
    });
    mountGlobalHttpRateLimitIngress(application, middleware);
    application.use(express.json());
    application.get('/health', healthHandler);
    application.get('/health/ready', healthHandler);
    application.get('/health/worker', healthHandler);
    application.post('/health', healthHandler);

    const { server, url } = await listen(application);
    try {
      const firstProbe = await fetch(`${url}/health`);
      const secondProbe = await fetch(`${url}/health/ready`);
      const headProbe = await fetch(`${url}/health/worker`, { method: 'HEAD' });
      const unsupportedMethod = await fetch(`${url}/health`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: '{malformed',
      });
      const bodyOnReadOnlyMethod = await getWithBody(`${url}/health`, '{"probe":true}');
      const disallowedPreflight = await fetch(`${url}/health`, {
        method: 'OPTIONS',
        headers: { 'Access-Control-Request-Method': 'POST' },
      });
      const allowedPreflight = await fetch(`${url}/health`, {
        method: 'OPTIONS',
        headers: { 'Access-Control-Request-Method': 'GET' },
      });
      const overBudgetProbe = await fetch(`${url}/health`);

      expect(firstProbe.status).toBe(200);
      expect(secondProbe.status).toBe(200);
      expect(headProbe.status).toBe(200);
      expect(unsupportedMethod.status).toBe(405);
      expect(unsupportedMethod.headers.get('allow')).toBe('GET, HEAD, OPTIONS');
      await expect(unsupportedMethod.json()).resolves.toMatchObject({
        code: 'HEALTH_ROUTE_METHOD_NOT_ALLOWED',
      });
      expect(bodyOnReadOnlyMethod.status).toBe(413);
      expect(bodyOnReadOnlyMethod.headers.get('connection')).toBe('close');
      expect(bodyOnReadOnlyMethod.headers.get('cache-control')).toBe('no-store');
      await expect(bodyOnReadOnlyMethod.json()).resolves.toMatchObject({
        code: 'HEALTH_ROUTE_BODY_NOT_ALLOWED',
      });
      expect(disallowedPreflight.status).toBe(405);
      expect(disallowedPreflight.headers.get('allow')).toBe('GET, HEAD, OPTIONS');
      expect(allowedPreflight.status).toBe(204);
      expect(overBudgetProbe.status).toBe(429);
      expect(healthHandler).toHaveBeenCalledTimes(3);
    } finally {
      await close(server);
      dateNow.mockRestore();
      warning.mockRestore();
    }
  });

  it('charges anonymous health traffic to both the shared API and health budgets', async () => {
    const dateNow = jest.spyOn(Date, 'now').mockReturnValue(0);
    const warning = jest
      .spyOn(Logger.prototype, 'warn')
      .mockImplementation(() => undefined);
    const application = express();
    const limiter = new GlobalHttpRateLimiter(
      undefined,
      configuration({ requestsPerWindow: 3, healthRequestsPerWindow: 2 }),
    );
    const generalConsume = jest.spyOn(limiter, 'consume');
    const healthConsume = jest.spyOn(limiter, 'consumeHealth');
    const middleware = new GlobalHttpRateLimitMiddleware(limiter);
    const healthHandler = jest.fn((_request, response) => response.status(200).end());
    const apiHandler = jest.fn((_request, response) => response.status(200).end());
    mountGlobalHttpRateLimitIngress(application, middleware);
    application.get('/health', healthHandler);
    application.get('/health/ready', healthHandler);
    application.get('/health/worker', healthHandler);
    application.get('/probe', apiHandler);

    const { server, url } = await listen(application);
    try {
      const firstHealth = await fetch(`${url}/health`);
      const secondHealth = await fetch(`${url}/health/ready`);
      const healthBudgetLimited = await fetch(`${url}/health/worker`);
      const generalBudgetLimited = await fetch(`${url}/probe`);

      expect(firstHealth.status).toBe(200);
      expect(secondHealth.status).toBe(200);
      expect(healthBudgetLimited.status).toBe(429);
      expect(generalBudgetLimited.status).toBe(429);
      expect(healthHandler).toHaveBeenCalledTimes(2);
      expect(apiHandler).not.toHaveBeenCalled();
      expect(generalConsume).toHaveBeenCalledTimes(4);
      expect(healthConsume).toHaveBeenCalledTimes(3);
    } finally {
      await close(server);
      dateNow.mockRestore();
      warning.mockRestore();
    }
  });

  it('bounds a 350-request anonymous health burst to the 300 permitted handler calls', async () => {
    const dateNow = jest.spyOn(Date, 'now').mockReturnValue(0);
    const warning = jest
      .spyOn(Logger.prototype, 'warn')
      .mockImplementation(() => undefined);
    const application = express();
    const limiter = new GlobalHttpRateLimiter(
      undefined,
      configuration({ requestsPerWindow: 1_000, healthRequestsPerWindow: 300 }),
    );
    const middleware = new GlobalHttpRateLimitMiddleware(limiter);
    const healthHandler = jest.fn((_request, response) => {
      response.status(200).end();
    });
    mountGlobalHttpRateLimitIngress(application, middleware);
    for (const path of ['/health', '/health/ready', '/health/worker']) {
      application.get(path, healthHandler);
    }

    const { server, url } = await listen(application);
    try {
      const responses = await Promise.all(
        Array.from({ length: 350 }, (_, index) =>
          fetch(`${url}${['/health', '/health/ready', '/health/worker'][index % 3]}`),
        ),
      );
      const allowed = responses.filter((response) => response.status === 200);
      const limited = responses.filter((response) => response.status === 429);
      await Promise.all(responses.map((response) => response.arrayBuffer()));

      expect(allowed).toHaveLength(300);
      expect(limited).toHaveLength(50);
      expect(healthHandler).toHaveBeenCalledTimes(300);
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
