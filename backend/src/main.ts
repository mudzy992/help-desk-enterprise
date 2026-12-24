import 'dotenv/config';
import { NestFactory } from '@nestjs/core';
import type { NestExpressApplication } from '@nestjs/platform-express';
import helmet from 'helmet';
import { AppModule } from './app.module';
import {
  ApiLifecycleService,
  registerApiShutdownSignals,
} from './modules/health/api-lifecycle.service';
import { mountHealthResponseCacheControl } from './modules/health/health-response-cache-control';
import { configureApplicationCors } from './common/cors/configure-application-cors';
import { mountGlobalHttpRateLimitIngress } from './common/global-http-policy/global-http-rate-limit.bootstrap';
import { GlobalHttpRateLimitMiddleware } from './common/global-http-policy/global-http-rate-limit.middleware';
import { createIncomingTraceContextMiddleware } from './common/observability/trace-context';
import { RecentRequestLogBuffer } from './common/request-context/recent-request-log.buffer';
import { RecentRequestLogStore } from './common/request-context/recent-request-log.store';
import { RequestContextLogger } from './common/request-context/request-context.logger';
import { RequestIdMiddleware } from './common/request-context/request-id.middleware';
import { RequestMetricsMiddleware } from './common/request-context/request-metrics.middleware';
import {
  applyApiHttpServerResourceBudget,
  type BudgetedHttpServer,
} from './common/request-context/http-server-resource-budget';
import {
  createSelectiveRawBodyJsonParser,
  createUrlencodedBodyParser,
} from './common/request-context/selective-raw-body-parser';
import { createGlobalValidationPipe } from './common/validation/create-global-validation-pipe';
import { startEventLoopLagMonitor } from './modules/observability/metrics/event-loop-lag.monitor';
import {
  createHttpMetricsMiddleware,
  HttpMetricsService,
} from './modules/ops-health/http-metrics.service';

async function bootstrap(): Promise<void> {
  const application = await NestFactory.create<NestExpressApplication>(
    AppModule,
    {
      bufferLogs: true,
      // W1.18: install explicit parsers below; only signed JSON webhook bytes are retained.
      bodyParser: false,
    },
  );
  applyApiHttpServerResourceBudget(
    application.getHttpServer() as BudgetedHttpServer,
  );
  // Extract W3C context at ingress so body-parser errors and downstream handlers
  // both execute inside the request context.
  application.use(createIncomingTraceContextMiddleware());
  // Set the health cache policy before CORS, rate limiting, parsers, guards, and
  // controllers so every health response (including errors) is non-cacheable.
  mountHealthResponseCacheControl(application);
  const apiLifecycle = application.get(ApiLifecycleService);
  registerApiShutdownSignals(apiLifecycle);
  // The drain signal handlers above must run before Nest begins module teardown.
  application.enableShutdownHooks();

  // Review 2026-09-25: behind Coolify/Traefik `request.ip` is the proxy unless
  // Express trusts it. TRUST_PROXY must match the real trusted proxy chain; the
  // limiter never parses X-Forwarded-For itself.
  const trustProxy = process.env.TRUST_PROXY?.trim();
  if (trustProxy !== undefined && trustProxy.length > 0) {
    const hops = Number(trustProxy);
    (
      application.getHttpAdapter().getInstance() as {
        set(name: string, value: unknown): void;
      }
    ).set('trust proxy', Number.isFinite(hops) ? hops : trustProxy);
  }

  // Request id is deliberately before the ingress policy so even a 429 has a
  // safe correlation id and the standard response headers.
  const requestIdMiddleware = new RequestIdMiddleware();
  application.use(
    (
      request: { headers: Record<string, unknown> },
      response: { setHeader(name: string, value: string): void },
      next: () => void,
    ) => {
      requestIdMiddleware.use(request, response, next);
    },
  );

  // Review 2026-09-25 (S9): standard security headers (HSTS, nosniff,
  // frame-ancestors none, no X-Powered-By). The API serves JSON and file
  // downloads only, so the strict default CSP is fine; CORP stays cross-origin
  // because the desk and the browser extension load attachments from here.
  application.use(
    helmet({ crossOriginResourcePolicy: { policy: 'cross-origin' } }),
  );
  configureApplicationCors(application, { preflightContinue: true });

  const requestContextLogger = new RequestContextLogger(
    application.get(RecentRequestLogBuffer),
    application.get(RecentRequestLogStore),
  );
  application.useLogger(requestContextLogger);
  const requestMetricsMiddleware = new RequestMetricsMiddleware(
    requestContextLogger,
  );
  application.use(
    (
      request: {
        headers: Record<string, unknown>;
        method?: string;
        originalUrl?: string;
        url?: string;
      },
      response: {
        statusCode?: number;
        once(event: 'finish', listener: () => void): unknown;
      },
      next: () => void,
    ) => {
      requestMetricsMiddleware.use(request, response, next);
    },
  );
  // Paket 2.7 (§4.3): per-minute request/5xx counters include limiter answers.
  application.use(
    createHttpMetricsMiddleware(application.get(HttpMetricsService)),
  );

  // W1.16: the shared IP budget is the last cheap ingress decision before any
  // request body is parsed. The CORS middleware uses preflightContinue=true, so
  // OPTIONS requests also pass through this limiter before receiving 204 here.
  mountGlobalHttpRateLimitIngress(
    application,
    application.get(GlobalHttpRateLimitMiddleware),
  );

  // W1.18: explicitly mount parsers after ingress limiting. Only the signed
  // Teams webhook retains raw JSON bytes; all other JSON requests are parsed
  // under the same 512 KB cap without keeping a second body representation.
  application.use(createSelectiveRawBodyJsonParser());
  application.use(createUrlencodedBodyParser());
  application.useGlobalPipes(createGlobalValidationPipe());

  const stopEventLoopLagMonitor =
    startEventLoopLagMonitor(requestContextLogger);
  process.once('beforeExit', stopEventLoopLagMonitor);
  const port = Number(process.env.PORT ?? 10001);
  await application.listen(port);
  apiLifecycle.markReady();
}

void bootstrap();
