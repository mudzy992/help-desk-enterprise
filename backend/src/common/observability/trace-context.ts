import { randomBytes } from 'node:crypto';
import {
  ROOT_CONTEXT,
  TraceFlags,
  isSpanContextValid,
  trace,
  type Context,
  type SpanContext,
  type TextMapGetter,
  type TextMapSetter,
} from '@opentelemetry/api';
import { AsyncLocalStorageContextManager } from '@opentelemetry/context-async-hooks';
import { W3CTraceContextPropagator } from '@opentelemetry/core';

export const traceParentHeaderName = 'traceparent';
export const traceStateHeaderName = 'tracestate';
export const maximumTraceParentLength = 256;
export const maximumTraceStateLength = 512;
export const maximumBullMqTraceMetadataLength = 1024;

export type TraceCarrier = Readonly<Record<string, unknown>>;
export type MutableTraceCarrier = Record<string, string>;
export type IncomingTraceRequest = { readonly headers: TraceCarrier };

const traceContextPropagator = new W3CTraceContextPropagator();
/** One independent OTel context manager shared by HTTP middleware and BullMQ. */
export const traceContextManager = new AsyncLocalStorageContextManager().enable();

const traceCarrierGetter: TextMapGetter<TraceCarrier> = {
  keys: (carrier) => Object.keys(carrier),
  get: (carrier, key) => {
    const value = carrier[key.toLowerCase()];
    if (typeof value !== 'string') return undefined;
    if (key.toLowerCase() === traceParentHeaderName && value.length > maximumTraceParentLength) {
      return undefined;
    }
    if (key.toLowerCase() === traceStateHeaderName && value.length > maximumTraceStateLength) {
      return undefined;
    }
    return value;
  },
};

const traceCarrierSetter: TextMapSetter = {
  set(carrier, key, value) {
    (carrier as MutableTraceCarrier)[key.toLowerCase()] = value;
  },
};

/**
 * Extracts only bounded W3C headers. The official propagator validates the
 * traceparent syntax and tracestate members; repeated/non-string Node header
 * values are not coerced into trusted context.
 */
export function extractW3CTraceContext(
  carrier: TraceCarrier,
  baseContext: Context = ROOT_CONTEXT,
): Context {
  return traceContextPropagator.extract(baseContext, carrier, traceCarrierGetter);
}

/** Create the local server span context that becomes active for one HTTP request. */
export function createServerTraceContext(carrier: TraceCarrier): Context {
  const extracted = extractW3CTraceContext(carrier);
  return contextWithChildSpan(extracted);
}

/** Runs downstream middleware/handlers with an extracted W3C parent and a local server context. */
export function runWithIncomingTraceContext<T>(
  carrier: TraceCarrier,
  callback: () => T,
): T {
  return traceContextManager.with(createServerTraceContext(carrier), callback);
}

/** Express middleware that establishes W3C context before parsers/handlers run. */
export function createIncomingTraceContextMiddleware() {
  return (
    request: IncomingTraceRequest,
    _response: unknown,
    next: () => void,
  ): void => {
    runWithIncomingTraceContext(request.headers, next);
  };
}

/** Runs a callback under a context supplied by a test or a queue adapter. */
export function runWithTraceContext<T>(context: Context, callback: () => T): T {
  return traceContextManager.with(context, callback);
}

/** A valid context for the current request/job, or undefined when no span is active. */
export function getActiveTraceSpanContext(
  context: Context = traceContextManager.active(),
): SpanContext | undefined {
  const spanContext = trace.getSpanContext(context);
  return spanContext !== undefined && isSpanContextValid(spanContext)
    ? spanContext
    : undefined;
}

/** The W3C traceparent for the current active span; no request payload is included. */
export function getActiveTraceParent(): string | undefined {
  const carrier: MutableTraceCarrier = {};
  traceContextPropagator.inject(traceContextManager.active(), carrier, traceCarrierSetter);
  return carrier[traceParentHeaderName];
}

/** Injects bounded W3C headers into a new carrier. */
export function injectW3CTraceContext(
  context: Context,
): MutableTraceCarrier {
  const carrier: MutableTraceCarrier = {};
  traceContextPropagator.inject(context, carrier, traceCarrierSetter);
  return carrier;
}

/** Builds a non-recording child context for the API server and BullMQ adapter. */
export function contextWithChildSpan(parentContext: Context): Context {
  const parent = trace.getSpanContext(parentContext);
  const validParent = parent !== undefined && isSpanContextValid(parent) ? parent : undefined;
  const spanContext: SpanContext = {
    traceId: validParent?.traceId ?? randomNonZeroHex(16),
    spanId: randomNonZeroHex(8),
    // Preserve only the W3C sampled bit. Reserved flag bits are not propagated.
    traceFlags: (validParent?.traceFlags ?? TraceFlags.NONE) & TraceFlags.SAMPLED,
    traceState: validParent?.traceState,
    isRemote: false,
  };
  return trace.setSpanContext(parentContext, spanContext);
}

/** Serialize only traceparent/tracestate for BullMQ's job metadata. */
export function serializeTraceMetadata(context: Context): string {
  const carrier = injectW3CTraceContext(context);
  if (carrier[traceParentHeaderName] === undefined) return '';
  const metadata = JSON.stringify(carrier);
  return metadata.length <= maximumBullMqTraceMetadataLength ? metadata : '';
}

/** Extract BullMQ job metadata without accepting arbitrary JSON fields. */
export function extractTraceMetadata(activeContext: Context, metadata: string): Context {
  if (metadata.length === 0 || metadata.length > maximumBullMqTraceMetadataLength) {
    return activeContext;
  }
  try {
    const parsed: unknown = JSON.parse(metadata);
    if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) {
      return activeContext;
    }
    const record = parsed as Record<string, unknown>;
    const traceparent = record[traceParentHeaderName];
    const tracestate = record[traceStateHeaderName];
    if (typeof traceparent !== 'string' || traceparent.length > maximumTraceParentLength) {
      return activeContext;
    }
    const carrier: Record<string, unknown> = { [traceParentHeaderName]: traceparent };
    if (typeof tracestate === 'string' && tracestate.length <= maximumTraceStateLength) {
      carrier[traceStateHeaderName] = tracestate;
    }
    const extracted = extractW3CTraceContext(carrier, activeContext);
    return getActiveTraceSpanContext(extracted) === undefined ? activeContext : extracted;
  } catch {
    return activeContext;
  }
}

function randomNonZeroHex(byteLength: number): string {
  let value = '';
  do {
    value = randomBytes(byteLength).toString('hex');
  } while (/^0+$/u.test(value));
  return value;
}
