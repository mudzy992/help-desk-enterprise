import {
  ROOT_CONTEXT,
  TraceFlags,
  isSpanContextValid,
  trace,
} from '@opentelemetry/api';
import { SpanKind } from 'bullmq';
import {
  bullMqTraceTelemetry,
} from './bullmq-trace-telemetry';
import {
  createIncomingTraceContextMiddleware,
  createServerTraceContext,
  extractTraceMetadata,
  getActiveTraceParent,
  getActiveTraceSpanContext,
  runWithIncomingTraceContext,
  traceContextManager,
} from './trace-context';

const upstreamTraceParent =
  '00-4bf92f3577b34da6a3ce929d0e0e4736-00f067aa0ba902b7-01';

describe('W3C trace context and BullMQ propagation adapter', () => {
  it('creates a local server context from a valid remote parent and preserves tracestate', async () => {
    await runWithIncomingTraceContext(
      {
        traceparent: upstreamTraceParent,
        tracestate: 'rojo=00f067aa0ba902b7,congo=t61rcWkgMzE',
      },
      async () => {
        const server = getActiveTraceSpanContext();
        expect(server).toBeDefined();
        expect(server?.traceId).toBe('4bf92f3577b34da6a3ce929d0e0e4736');
        expect(server?.spanId).not.toBe('00f067aa0ba902b7');
        expect(server?.traceFlags).toBe(TraceFlags.SAMPLED);
        expect(server?.traceState?.serialize()).toBe('rojo=00f067aa0ba902b7,congo=t61rcWkgMzE');
        expect(getActiveTraceParent()).toMatch(
          /^00-4bf92f3577b34da6a3ce929d0e0e4736-[0-9a-f]{16}-01$/u,
        );
        await Promise.resolve();
        expect(getActiveTraceSpanContext()?.spanId).toBe(server?.spanId);
      },
    );
  });

  it('establishes W3C context in an incoming HTTP middleware before downstream handlers', () => {
    let observedTraceId: string | undefined;
    const middleware = createIncomingTraceContextMiddleware();

    middleware(
      { headers: { traceparent: upstreamTraceParent } },
      {},
      () => {
        observedTraceId = getActiveTraceSpanContext()?.traceId;
      },
    );

    expect(observedTraceId).toBe('4bf92f3577b34da6a3ce929d0e0e4736');
    expect(getActiveTraceSpanContext()).toBeUndefined();
  });

  it('propagates API → BullMQ producer metadata → worker consumer context', async () => {
    let serverSpanId = '';
    let producerTraceParent = '';
    let workerTraceId = '';
    let workerSpanId = '';

    await runWithIncomingTraceContext({ traceparent: upstreamTraceParent }, async () => {
      const server = getActiveTraceSpanContext();
      if (server === undefined) throw new Error('server span context missing');
      serverSpanId = server.spanId;

      const producerSpan = bullMqTraceTelemetry.tracer.startSpan('add', {
        kind: SpanKind.PRODUCER,
      });
      const producerContext = producerSpan.setSpanOnContext(traceContextManager.active());
      const metadata = bullMqTraceTelemetry.contextManager.getMetadata(producerContext);
      expect(metadata.length).toBeLessThanOrEqual(1024);
      expect(Object.keys(JSON.parse(metadata) as Record<string, unknown>).sort()).toEqual([
        'traceparent',
      ]);
      producerTraceParent = (JSON.parse(metadata) as { traceparent: string }).traceparent;

      const extractedProducerContext = bullMqTraceTelemetry.contextManager.fromMetadata(
        ROOT_CONTEXT,
        metadata,
      );
      const producerContextSpan = trace.getSpanContext(extractedProducerContext);
      expect(producerContextSpan?.traceId).toBe(server.traceId);
      expect(producerContextSpan?.spanId).not.toBe(serverSpanId);

      const workerSpan = bullMqTraceTelemetry.tracer.startSpan(
        'process',
        { kind: SpanKind.CONSUMER },
        extractedProducerContext,
      );
      const workerContext = workerSpan.setSpanOnContext(extractedProducerContext);
      await bullMqTraceTelemetry.contextManager.with(workerContext, async () => {
        const active = getActiveTraceSpanContext();
        if (active === undefined) throw new Error('worker span context missing');
        workerTraceId = active.traceId;
        workerSpanId = active.spanId;
        await Promise.resolve();
        expect(getActiveTraceSpanContext()?.spanId).toBe(workerSpanId);
      });
    });

    const producer = producerTraceParent.split('-');
    expect(producer[1]).toBe('4bf92f3577b34da6a3ce929d0e0e4736');
    expect(workerTraceId).toBe('4bf92f3577b34da6a3ce929d0e0e4736');
    expect(workerSpanId).not.toBe(producer[2]);
    expect(workerSpanId).not.toBe(serverSpanId);
  });

  it('starts a valid unsampled root when the inbound context is absent or invalid', () => {
    const context = createServerTraceContext({ traceparent: '00-00000000000000000000000000000000-0000000000000000-01' });
    const spanContext = getActiveTraceSpanContext(context);
    expect(spanContext).toBeDefined();
    expect(isSpanContextValid(spanContext!)).toBe(true);
    expect(spanContext?.traceFlags).toBe(TraceFlags.NONE);

    const missing = createServerTraceContext({});
    const missingSpanContext = getActiveTraceSpanContext(missing);
    expect(missingSpanContext?.traceId).not.toBe(spanContext?.traceId);
  });

  it('ignores malformed or oversized BullMQ metadata without changing the active parent', () => {
    const parentContext = createServerTraceContext({ traceparent: upstreamTraceParent });
    const parent = getActiveTraceSpanContext(parentContext);
    expect(parent).toBeDefined();
    expect(extractTraceMetadata(parentContext, '{not-json')).toBe(parentContext);
    expect(extractTraceMetadata(parentContext, 'x'.repeat(1025))).toBe(parentContext);
    expect(extractTraceMetadata(parentContext, JSON.stringify({ traceparent: 'not-a-trace' }))).toBe(
      parentContext,
    );
  });
});
