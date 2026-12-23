import type { Server } from 'node:http';

export type ApiHttpServerResourceBudget = {
  readonly maxHeaderSizeBytes: number;
  readonly maxHeadersCount: number;
  readonly headersTimeoutMs: number;
  readonly requestTimeoutMs: number;
  readonly keepAliveTimeoutMs: number;
  readonly maxRequestsPerSocket: number;
  readonly maxConnections: number;
};

/** Explicit Node HTTP ingress caps; keep the body receive deadline upload-safe. */
export const apiHttpServerResourceBudget = {
  maxHeaderSizeBytes: 16 * 1024,
  maxHeadersCount: 100,
  headersTimeoutMs: 10_000,
  requestTimeoutMs: 180_000,
  keepAliveTimeoutMs: 5_000,
  maxRequestsPerSocket: 1_000,
  // Per API process; includes keep-alive and upgraded WebSocket/Socket.IO sockets.
  maxConnections: 4_096,
} satisfies ApiHttpServerResourceBudget;

/** Node exposes maxHeaderSize at server creation/runtime but omits it from Server typings. */
export type BudgetedHttpServer = Server & {
  maxHeaderSize?: number;
};

/**
 * Apply before listen: bound active sockets, header parsing, request assembly
 * and keep-alive reuse for every API route. `maxConnections` also caps upgraded
 * WebSocket sockets, so scale API replicas rather than raising it without load
 * evidence. Do not set `server.timeout`; that socket-inactivity timer would also
 * govern upgraded long-lived connections.
 */
export function applyApiHttpServerResourceBudget(
  server: BudgetedHttpServer,
  budget: ApiHttpServerResourceBudget = apiHttpServerResourceBudget,
): void {
  server.maxHeaderSize = budget.maxHeaderSizeBytes;
  server.maxHeadersCount = budget.maxHeadersCount;
  server.headersTimeout = budget.headersTimeoutMs;
  server.requestTimeout = budget.requestTimeoutMs;
  server.keepAliveTimeout = budget.keepAliveTimeoutMs;
  server.maxRequestsPerSocket = budget.maxRequestsPerSocket;
  server.maxConnections = budget.maxConnections;
}
