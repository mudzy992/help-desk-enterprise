import {
  trace,
  type Context,
} from '@opentelemetry/api';
import type {
  ContextManager as BullMqContextManager,
  Span as BullMqSpan,
  SpanOptions as BullMqSpanOptions,
  Telemetry as BullMqTelemetry,
  Tracer as BullMqTracer,
} from 'bullmq';
import {
  contextWithChildSpan,
  extractTraceMetadata,
  serializeTraceMetadata,
  traceContextManager,
} from './trace-context';

const contextManager: BullMqContextManager<Context> = {
  active: () => traceContextManager.active(),
  with: (context, callback) => traceContextManager.with(context, callback),
  getMetadata: serializeTraceMetadata,
  fromMetadata: extractTraceMetadata,
};

const tracer: BullMqTracer<Context> = {
  startSpan(
    _name: string,
    _options?: BullMqSpanOptions,
    parentContext?: Context,
  ): BullMqSpan<Context> {
    const childContext = contextWithChildSpan(parentContext ?? traceContextManager.active());
    const span = trace.getSpan(childContext);
    if (span === undefined) {
      // `contextWithChildSpan` always installs a valid non-recording span.
      throw new Error('BullMQ trace context did not contain a child span');
    }
    return {
      setSpanOnContext: (context) => trace.setSpan(context, span),
      // This adapter is propagation-only: the app does not configure a span
      // exporter here. BullMQ still gets valid parent/child W3C context.
      setAttribute: () => undefined,
      setAttributes: () => undefined,
      addEvent: () => undefined,
      recordException: () => undefined,
      end: () => undefined,
    };
  },
};

/**
 * BullMQ's telemetry hook uses its OpenTelemetry-shaped API. Its job metadata
 * carries only W3C traceparent/tracestate; no request/job payload is copied.
 */
export const bullMqTraceTelemetry: BullMqTelemetry<Context> = {
  tracer,
  contextManager,
};
