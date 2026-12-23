import { createServer, request as httpRequest, type Server } from 'node:http';
import { connect } from 'node:net';
import {
  apiHttpServerResourceBudget,
  applyApiHttpServerResourceBudget,
  type ApiHttpServerResourceBudget,
  type BudgetedHttpServer,
} from './http-server-resource-budget';

async function listen(server: Server): Promise<number> {
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', resolve);
  });
  const address = server.address();
  if (address === null || typeof address === 'string') {
    throw new Error('expected a TCP listen address');
  }
  return address.port;
}

async function close(server: Server): Promise<void> {
  await new Promise<void>((resolve, reject) => {
    server.close((error) => (error ? reject(error) : resolve()));
  });
}

function sendOversizedHeader(port: number): Promise<string> {
  return new Promise((resolve, reject) => {
    const socket = connect(port, '127.0.0.1');
    let response = '';
    const timeout = setTimeout(() => {
      socket.destroy();
      reject(new Error('timed out waiting for Node to reject oversized headers'));
    }, 2_000);
    timeout.unref();

    socket.once('connect', () => {
      socket.write(
        `GET /health HTTP/1.1\r\nHost: localhost\r\nX-Fill: ${'a'.repeat(apiHttpServerResourceBudget.maxHeaderSizeBytes)}\r\n\r\n`,
      );
    });
    socket.on('data', (chunk) => {
      response += chunk.toString('utf8');
    });
    socket.once('end', () => {
      clearTimeout(timeout);
      resolve(response);
    });
    socket.once('error', (error) => {
      clearTimeout(timeout);
      reject(error);
    });
  });
}

describe('API Node HTTP resource budget (W9.9, BA-health-09)', () => {
  it('sets the explicit header, request, keep-alive and socket reuse ceilings before listen', () => {
    const server = createServer();
    const budgetedServer = server as BudgetedHttpServer;
    try {
      applyApiHttpServerResourceBudget(budgetedServer);

      expect(budgetedServer.maxHeaderSize).toBe(apiHttpServerResourceBudget.maxHeaderSizeBytes);
      expect(budgetedServer.maxHeadersCount).toBe(apiHttpServerResourceBudget.maxHeadersCount);
      expect(budgetedServer.headersTimeout).toBe(apiHttpServerResourceBudget.headersTimeoutMs);
      expect(budgetedServer.requestTimeout).toBe(apiHttpServerResourceBudget.requestTimeoutMs);
      expect(budgetedServer.keepAliveTimeout).toBe(apiHttpServerResourceBudget.keepAliveTimeoutMs);
      expect(budgetedServer.maxRequestsPerSocket).toBe(apiHttpServerResourceBudget.maxRequestsPerSocket);
      expect(budgetedServer.maxConnections).toBe(apiHttpServerResourceBudget.maxConnections);
      // Intentionally unchanged for upgraded long-lived WebSocket sockets.
      expect(budgetedServer.timeout).toBe(0);
    } finally {
      server.close();
    }
  });

  it('rejects a header-count overflow before route dispatch', async () => {
    let observedHeaders = 0;
    const server = createServer((request, response) => {
      observedHeaders = Object.keys(request.headers).length;
      response.end();
    });
    const testBudget: ApiHttpServerResourceBudget = {
      ...apiHttpServerResourceBudget,
      maxHeadersCount: 4,
    };
    applyApiHttpServerResourceBudget(server as BudgetedHttpServer, testBudget);
    const port = await listen(server);

    try {
      const status = await new Promise<number>((resolve, reject) => {
        const headers = Object.fromEntries(
          Array.from({ length: 12 }, (_, index) => [`X-Budget-${index}`, 'value']),
        );
        const request = httpRequest(
          {
            hostname: '127.0.0.1',
            port,
            path: '/',
            headers: { ...headers, Connection: 'close' },
          },
          (response) => {
            response.resume();
            response.once('end', () => resolve(response.statusCode ?? 0));
            response.once('error', reject);
          },
        );
        request.once('error', reject);
        request.end();
      });

      // Node releases differ on parser overflow: some emit 400, newer releases
      // use the standard 431 status. Both must reject before route dispatch.
      expect([400, 431]).toContain(status);
      expect(observedHeaders).toBe(0);
    } finally {
      await close(server);
    }
  });

  it('drops new TCP connections at the configured per-process socket ceiling', async () => {
    const acceptedConnections = jest.fn();
    const server = createServer();
    server.on('connection', acceptedConnections);
    const testBudget: ApiHttpServerResourceBudget = {
      ...apiHttpServerResourceBudget,
      maxConnections: 2,
    };
    applyApiHttpServerResourceBudget(server as BudgetedHttpServer, testBudget);
    const dropped = new Promise<void>((resolve) => server.once('drop', resolve));
    const port = await listen(server);
    const clients = Array.from({ length: 3 }, () => connect(port, '127.0.0.1'));

    try {
      await Promise.all(clients.map((socket) => new Promise<void>((resolve) => {
        socket.once('connect', resolve);
        socket.once('error', () => resolve());
        socket.once('close', () => resolve());
      })));
      await Promise.race([
        dropped,
        new Promise<never>((_resolve, reject) => {
          const timeout = setTimeout(
            () => reject(new Error('Node did not drop the socket over its configured maximum')),
            2_000,
          );
          timeout.unref();
        }),
      ]);

      expect(server.maxConnections).toBe(2);
      expect(acceptedConnections).toHaveBeenCalledTimes(2);
    } finally {
      clients.forEach((socket) => socket.destroy());
      await close(server);
    }
  });

  it('returns 431 before route dispatch when the request header block exceeds 16 KiB', async () => {
    const dispatch = jest.fn((_request, response) => response.end('reached route'));
    const server = createServer(dispatch);
    applyApiHttpServerResourceBudget(server as BudgetedHttpServer);
    const port = await listen(server);

    try {
      const response = await sendOversizedHeader(port);
      expect(response.split('\r\n', 1)[0]).toBe('HTTP/1.1 431 Request Header Fields Too Large');
      expect(dispatch).not.toHaveBeenCalled();
    } finally {
      await close(server);
    }
  });
});
