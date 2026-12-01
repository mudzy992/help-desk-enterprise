import { test, expect } from '@playwright/test';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { ApiClient } from '../helpers/api-client';

/*
  W2.61 (`BA-groups-09`): `GET /groups` became a cursor-paginated collection.
  The shared E2E stack is deployed from `master`, so a pull request is measured
  against the previous API. `requestCollection` has to read either shape — and
  it has to *walk* the cursors once the paged one is live, otherwise every spec
  that needs "all groups" would silently see only the first page.

  No stack, no browser: the shape is the contract under test here.
*/

async function withServer(
  handler: (url: URL, response: import('node:http').ServerResponse) => void,
  run: (baseUrl: string) => Promise<void>,
): Promise<void> {
  const server: Server = createServer((request, response) => {
    const url = new URL(request.url ?? '/', 'http://127.0.0.1');
    response.setHeader('content-type', 'application/json');
    handler(url, response);
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address() as AddressInfo;
  try {
    await run(`http://127.0.0.1:${port}`);
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
}

test('reads the pre-pagination array shape without sending page parameters', async () => {
  const seen: string[] = [];
  await withServer(
    (url, response) => {
      seen.push(url.search);
      response.end(JSON.stringify([{ id: 'g1' }, { id: 'g2' }]));
    },
    async (baseUrl) => {
      const api = new ApiClient(baseUrl, baseUrl);
      const groups = await api.requestCollection<{ id: string }>('/groups');
      expect(groups.map((group) => group.id)).toEqual(['g1', 'g2']);
      // An older API rejects unknown query keys (`forbidNonWhitelisted`).
      expect(seen).toEqual(['']);
    },
  );
});

test('walks every cursor page once the paged shape is live', async () => {
  const requested: string[] = [];
  await withServer(
    (url, response) => {
      requested.push(url.search);
      const cursor = url.searchParams.get('cursor');
      if (cursor === null) {
        response.end(
          JSON.stringify({
            items: [{ id: 'g1' }, { id: 'g2' }],
            total: 3,
            take: 2,
            cursor: null,
            nextCursor: 'page-2',
            hasMore: true,
          }),
        );
        return;
      }
      expect(url.searchParams.get('take')).toBe('2');
      response.end(
        JSON.stringify({
          items: [{ id: 'g3' }],
          total: 3,
          take: 2,
          cursor: 'page-2',
          nextCursor: null,
          hasMore: false,
        }),
      );
    },
    async (baseUrl) => {
      const api = new ApiClient(baseUrl, baseUrl);
      const groups = await api.requestCollection<{ id: string }>('/groups', 2);
      expect(groups.map((group) => group.id)).toEqual(['g1', 'g2', 'g3']);
      expect(requested).toEqual(['', '?take=2&cursor=page-2']);
    },
  );
});

test('stops at a single page when the first answer says there is no more', async () => {
  const requested: string[] = [];
  await withServer(
    (url, response) => {
      requested.push(url.search);
      response.end(
        JSON.stringify({
          items: [{ id: 'g1' }],
          total: 1,
          take: 50,
          cursor: null,
          nextCursor: null,
          hasMore: false,
        }),
      );
    },
    async (baseUrl) => {
      const api = new ApiClient(baseUrl, baseUrl);
      const groups = await api.requestCollection<{ id: string }>('/groups');
      expect(groups).toHaveLength(1);
      expect(requested).toEqual(['']);
    },
  );
});

test('refuses an answer that is neither a list nor a paged list', async () => {
  await withServer(
    (_url, response) => {
      response.end(JSON.stringify({ entries: [] }));
    },
    async (baseUrl) => {
      const api = new ApiClient(baseUrl, baseUrl);
      await expect(api.requestCollection('/groups')).rejects.toThrow(
        /returned neither a list nor a paged list/,
      );
    },
  );
});

test('refuses a page that claims more rows without a cursor', async () => {
  await withServer(
    (_url, response) => {
      response.end(
        JSON.stringify({ items: [{ id: 'g1' }], total: 2, take: 1, cursor: null, nextCursor: null, hasMore: true }),
      );
    },
    async (baseUrl) => {
      const api = new ApiClient(baseUrl, baseUrl);
      await expect(api.requestCollection('/groups', 1)).rejects.toThrow(
        /reported another page without a next cursor/,
      );
    },
  );
});
