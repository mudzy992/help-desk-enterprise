import { randomUUID } from 'node:crypto';
import { createServer as createHttpServer } from 'node:http';
import { Server, type Socket } from 'socket.io';
import { io as createSocketClient, type Socket as ClientSocket } from 'socket.io-client';
import Redis from 'ioredis';
import { loadRedisConfiguration } from '../redis/load-redis-configuration';
import {
  createWebsocketRedisAdapter,
  type WebsocketRedisAdapterHandle,
} from '../../modules/websocket/ws-redis-adapter';
import { broadcastAdminConfigUpdated } from '../../modules/websocket/broadcast-user-realtime';
import { AdminConfigRealtimeHub } from './admin-config-realtime.hub';
import { adminRealtimeRoomName } from './admin-config-realtime.types';
import {
  buildAdminConfigRealtimeMessage,
  publishAdminConfigRealtime,
  startAdminConfigRealtimeSubscriber,
  type AdminConfigRealtimePublisher,
} from './admin-config-realtime.bridge';

const describeIfRedis = process.env.REDIS_HOST ? describe : describe.skip;

type Instance = {
  readonly server: Server;
  readonly address: string;
  readonly handle: WebsocketRedisAdapterHandle;
  readonly hub: AdminConfigRealtimeHub;
  readonly close: () => Promise<void>;
};

const logger = { warn: () => undefined, log: () => undefined };

/**
 * One API instance: a Socket.IO server with the Redis adapter, the local admin hub,
 * the subscriber that listens for other instances' changes, and the same broadcast
 * function the real gateway uses.
 */
async function createInstance(): Promise<Instance> {
  const handle = createWebsocketRedisAdapter(loadRedisConfiguration(), logger);
  if (handle === null) throw new Error('Redis adapter handle was not created');
  const httpServer = createHttpServer();
  const server = new Server(httpServer, { transports: ['websocket'] });
  server.adapter(handle.adapter);
  server.on('connection', (socket: Socket) => {
    const user = socket.handshake.auth.user;
    if (typeof user === 'string') {
      socket.data.principal = {
        subjectId: user,
        sessionId: null,
        jti: user,
        issuedAt: 1,
        expiresAt: 9_999_999_999,
        authzVersion: 1,
      };
    }
    void socket.join(adminRealtimeRoomName);
  });
  await new Promise<void>((resolve, reject) => {
    httpServer.once('error', reject);
    httpServer.listen(0, '127.0.0.1', () => {
      httpServer.off('error', reject);
      resolve();
    });
  });
  const address = httpServer.address();
  if (address === null || typeof address === 'string') {
    await server.close();
    await handle.close();
    throw new Error('Socket.IO test server did not bind to a TCP port');
  }

  const hub = new AdminConfigRealtimeHub();
  // The gateway does exactly this: local hub event -> broadcast to this instance.
  hub.subscribe((payload) => broadcastAdminConfigUpdated(server, payload));

  const subscriberClient = new Redis({
    host: loadRedisConfiguration().host,
    port: loadRedisConfiguration().port,
    username: loadRedisConfiguration().username,
    password: loadRedisConfiguration().password,
    keyPrefix: loadRedisConfiguration().keyPrefix,
    tls: loadRedisConfiguration().tls,
    lazyConnect: true,
  });
  subscriberClient.on('error', () => undefined);
  const subscription = await startAdminConfigRealtimeSubscriber({
    source: subscriberClient,
    logger,
    apply: (message) => {
      for (const entry of message.entries) hub.publish(entry);
    },
  });

  return {
    server,
    address: `http://127.0.0.1:${address.port}`,
    handle,
    hub,
    close: async () => {
      await subscription.close();
      subscriberClient.disconnect();
      await server.close();
      await handle.close();
    },
  };
}

const waitForEvent = (client: ClientSocket, event: string) =>
  new Promise<unknown>((resolve) => client.once(event, (payload: unknown) => resolve(payload)));

describeIfRedis('admin config realtime cross-instance (W1.12, BA-xcut-16)', () => {
  jest.setTimeout(60_000);

  it('admin promjena na instanci A stize do socketa spojenog na instancu B', async () => {
    /*
      Ovo je tacno nalaz: prije W1.12 je `AdminConfigRealtimeHub` bio `Set` listenera
      u jednom procesu, pa je admin promjena na A emitovana samo A-ovim socketima, a
      B-ov admin ekran je ostajao na starom stanju do reload-a. Dvije Socket.IO
      instance + pravi Redis pub/sub dokazuju da most stvarno prelazi granicu replike.
    */
    const instanceA = await createInstance();
    const instanceB = await createInstance();
    let client: ClientSocket | undefined;
    try {
      client = createSocketClient(instanceB.address, {
        transports: ['websocket'],
        auth: { user: 'admin-na-b' },
      });
      await waitForEvent(client, 'connect');
      // Give the server a moment to put the socket in the admin room.
      await new Promise((resolve) => setTimeout(resolve, 200));

      const received = waitForEvent(client, 'admin.config.updated');
      // Instance A makes the change exactly as the interceptor does: local hub first,
      // then the bridge for everyone else.
      const payload = {
        domain: 'routing',
        action: 'update',
        actorUserId: 'admin-1',
        actorName: 'Emir H.',
        occurredAt: new Date().toISOString(),
      } as const;
      instanceA.hub.publish(payload);
      await publishAdminConfigRealtime(
        {
          status: 'ready',
          publish: (channel: string, message: string) =>
            instanceA.handle.publishClient.publish(channel, message),
        } satisfies AdminConfigRealtimePublisher,
        /*
          Both instances live in this one process, so they would share the module-level
          `adminConfigRealtimeInstanceId` — and B would skip A's message as "my own".
          In production each process has its own id; here the origin is stated
          explicitly so the test exercises the cross-instance path it is about.
        */
        buildAdminConfigRealtimeMessage([payload], 'instance-a'),
      );

      await expect(received).resolves.toMatchObject({
        domain: 'routing',
        action: 'update',
        actorName: 'Emir H.',
      });
    } finally {
      client?.disconnect();
      await instanceA.close();
      await instanceB.close();
    }
  });

  it('promjena se ne emituje dvaput na instanci koja ju je napravila', async () => {
    /*
      Publisher ne smije rebroadcastovati sopstvenu poruku: socketi na A dobiju
      dogadjaj jednom (lokalno iz interceptora), ne dvaput (jos jednom iz sopstvene
      Redis poruke). Duplirani `admin.config.updated` bi na svakom admin ekranu
      pokrenuo dva refresh-a.
    */
    const instanceA = await createInstance();
    let client: ClientSocket | undefined;
    try {
      client = createSocketClient(instanceA.address, {
        transports: ['websocket'],
        auth: { user: 'admin-na-a' },
      });
      await waitForEvent(client, 'connect');
      await new Promise((resolve) => setTimeout(resolve, 200));

      const seen: unknown[] = [];
      client.on('admin.config.updated', (payload: unknown) => seen.push(payload));
      const payload = {
        domain: 'sla',
        action: 'update',
        actorUserId: 'admin-2',
        actorName: 'Lejla B.',
        occurredAt: new Date().toISOString(),
      } as const;
      instanceA.hub.publish(payload);
      await publishAdminConfigRealtime(
        {
          status: 'ready',
          publish: (channel: string, message: string) =>
            instanceA.handle.publishClient.publish(channel, message),
        } satisfies AdminConfigRealtimePublisher,
        buildAdminConfigRealtimeMessage([payload]),
      );
      await new Promise((resolve) => setTimeout(resolve, 600));
      expect(seen).toHaveLength(1);
    } finally {
      client?.disconnect();
      await instanceA.close();
    }
  });

  it('most ne nosi sadrzaj konfiguracije — samo ko, sta i kada', async () => {
    /*
      Poruka je `AdminConfigUpdatedPayload` i nista vise. Ovo je granica koja drzi
      adminski realtime bezbjednim za slanje kroz broker: primaoc ne moze procuriti
      vrijednost koju poruka ne sadrzi.
    */
    const payload = {
      domain: 'catalog',
      action: 'create',
      actorUserId: 'admin-3',
      actorName: 'Amra H.',
      occurredAt: new Date().toISOString(),
    } as const;
    const message = buildAdminConfigRealtimeMessage([payload]);
    expect(JSON.stringify(message)).not.toMatch(/secret|password|token|credential/i);
    expect(Object.keys(message.entries[0] ?? {}).sort()).toEqual([
      'action',
      'actorName',
      'actorUserId',
      'domain',
      'occurredAt',
    ]);
    expect(randomUUID()).toBeDefined();
  });
});
