import { randomUUID } from 'node:crypto';
import { getActiveTraceSpanContext, runWithIncomingTraceContext } from './trace-context';
import { createBullMqRootConfiguration } from '../redis/create-bullmq-root-configuration';
import { loadRedisConfiguration } from '../redis/load-redis-configuration';
import { Queue, Worker } from 'bullmq';

const describeIfRedis = process.env.REDIS_HOST?.trim() ? describe : describe.skip;
const inboundTraceParent =
  '00-4bf92f3577b34da6a3ce929d0e0e4736-00f067aa0ba902b7-01';

describeIfRedis('BA-xcut-21 HTTP → BullMQ → worker trace propagation (real Redis)', () => {
  jest.setTimeout(20_000);

  it('stores W3C parent metadata in Redis and restores a child context in the worker', async () => {
    const root = createBullMqRootConfiguration(loadRedisConfiguration());
    const queueName = `w115-trace-${randomUUID()}`;
    const prefix = `${root.prefix}:w115:${randomUUID()}`;
    const queue = new Queue(queueName, { ...root, prefix });
    let worker: Worker | undefined;
    let resolveObserved: ((value: {
      readonly traceId: string;
      readonly spanId: string;
      readonly producerTraceParent: string;
    }) => void) | undefined;
    const observed = new Promise<{
      readonly traceId: string;
      readonly spanId: string;
      readonly producerTraceParent: string;
    }>((resolve) => {
      resolveObserved = resolve;
    });

    try {
      worker = new Worker(
        queueName,
        async (job) => {
          const active = getActiveTraceSpanContext();
          const metadata = job.opts.telemetry?.metadata;
          if (active === undefined || typeof metadata !== 'string') {
            throw new Error('worker did not receive BullMQ trace context metadata');
          }
          const parent = JSON.parse(metadata) as { readonly traceparent?: unknown };
          if (typeof parent.traceparent !== 'string') {
            throw new Error('BullMQ metadata has no W3C traceparent');
          }
          resolveObserved?.({
            traceId: active.traceId,
            spanId: active.spanId,
            producerTraceParent: parent.traceparent,
          });
          return 'trace-context-observed';
        },
        { ...root, prefix },
      );

      let serverSpanId = '';
      await runWithIncomingTraceContext({ traceparent: inboundTraceParent }, async () => {
        const serverSpan = getActiveTraceSpanContext();
        if (serverSpan === undefined) throw new Error('HTTP server trace context missing');
        serverSpanId = serverSpan.spanId;
        await queue.add('trace-probe', { safe: true }, { removeOnComplete: true });
      });

      const result = await observed;
      const producer = result.producerTraceParent.split('-');
      expect(result.traceId).toBe('4bf92f3577b34da6a3ce929d0e0e4736');
      expect(producer[1]).toBe(result.traceId);
      expect(producer[2]).not.toBe(serverSpanId);
      expect(result.spanId).not.toBe(producer[2]);
      expect(result.spanId).not.toBe(serverSpanId);
    } finally {
      await worker?.close(true).catch(() => undefined);
      await queue.obliterate({ force: true }).catch(() => undefined);
      await queue.close().catch(() => undefined);
    }
  });
});
