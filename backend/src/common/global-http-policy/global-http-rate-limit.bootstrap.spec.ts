import { Logger, Controller, Module, Post, Req, Res } from '@nestjs/common';
import { NestFactory } from '@nestjs/core';
import type { NestExpressApplication } from '@nestjs/platform-express';
import type { Request, Response } from 'express';
import type { AddressInfo } from 'node:net';
import {
  signSimulatorActivity,
  simulatorSignatureHeader,
  simulatorTimestampHeader,
  verifySimulatorActivity,
} from '../../modules/teams/simulator-signature';
import { mountGlobalHttpRateLimitIngress } from './global-http-rate-limit.bootstrap';
import { GlobalHttpRateLimiter } from './global-http-rate-limit';
import { GlobalHttpRateLimitMiddleware } from './global-http-rate-limit.middleware';
import {
  globalHttpRateLimitTokens,
  type GlobalHttpRateLimitConfiguration,
} from './global-http-rate-limit.configuration';

type RawBodyRequest = Request & { readonly rawBody?: Buffer };

const simulatorSecret = 'global-http-rate-limit-bootstrap-test-secret';
const bootstrapConfiguration: GlobalHttpRateLimitConfiguration = {
  enabled: true,
  windowSeconds: 60,
  requestsPerWindow: 1,
  keySecret: Buffer.from('global-http-rate-limit-bootstrap-key'),
};

@Controller()
class GlobalHttpRateLimitBootstrapProbeController {
  @Post('probe')
  probe(
    @Req() request: Request & { readonly body?: unknown },
    @Res() response: Response,
  ): void {
    response.status(201).json({ body: request.body });
  }

  @Post('signed-webhook')
  signedWebhook(
    @Req() request: RawBodyRequest,
    @Res() response: Response,
  ): void {
    try {
      verifySimulatorActivity({
        secret: simulatorSecret,
        signature: request.headers[simulatorSignatureHeader] as string | undefined,
        timestamp: request.headers[simulatorTimestampHeader] as string | undefined,
        rawBody: request.rawBody?.toString('utf8') ?? '',
      });
      response.status(204).end();
    } catch {
      response.status(401).end();
    }
  }
}

@Module({
  controllers: [GlobalHttpRateLimitBootstrapProbeController],
  providers: [
    {
      provide: globalHttpRateLimitTokens.configuration,
      useValue: bootstrapConfiguration,
    },
    GlobalHttpRateLimiter,
    GlobalHttpRateLimitMiddleware,
  ],
})
class GlobalHttpRateLimitBootstrapProbeModule {}

async function createApplication(): Promise<{
  readonly application: NestExpressApplication;
  readonly url: string;
}> {
  const application = await NestFactory.create<NestExpressApplication>(
    GlobalHttpRateLimitBootstrapProbeModule,
    { rawBody: true, logger: false },
  );
  mountGlobalHttpRateLimitIngress(
    application,
    application.get(GlobalHttpRateLimitMiddleware),
  );
  // This mirrors main.ts: install the size-bounded parser only after the shared
  // ingress middleware. Nest's automatic urlencoded parser is registered later
  // during init(), after these explicit app.use() layers.
  application.useBodyParser('json', { limit: '512kb' });
  await application.listen(0, '127.0.0.1');
  const address = application.getHttpServer().address() as AddressInfo | null;
  if (address === null || typeof address === 'string') {
    throw new Error('expected a TCP listen address');
  }
  return { application, url: `http://127.0.0.1:${address.port}` };
}

describe('W1.16 Nest ingress bootstrap', () => {
  let warning: jest.SpyInstance;

  beforeEach(() => {
    warning = jest
      .spyOn(Logger.prototype, 'warn')
      .mockImplementation(() => undefined);
  });

  afterEach(() => {
    jest.restoreAllMocks();
  });

  it('runs the global limiter before Nest JSON parsing and route dispatch', async () => {
    const { application, url } = await createApplication();
    try {
      const accepted = await fetch(`${url}/probe`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
        body: 'accepted=true',
      });
      const rejectedMalformedBody = await fetch(`${url}/probe`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: '{malformed',
      });

      expect(accepted.status).toBe(201);
      await expect(accepted.json()).resolves.toEqual({
        body: { accepted: 'true' },
      });
      expect(rejectedMalformedBody.status).toBe(429);
      await expect(rejectedMalformedBody.json()).resolves.toMatchObject({
        code: 'GLOBAL_HTTP_RATE_LIMITED',
      });
      expect(warning).toHaveBeenCalledWith(
        expect.stringContaining('global_http_rate_limit_store=degraded'),
      );
    } finally {
      await application.close();
    }
  });

  it('preserves the exact raw JSON bytes used to verify a signed webhook', async () => {
    const { application, url } = await createApplication();
    try {
      const rawBody = '{ "activity" : "signed bytes stay exact" }\n';
      const timestamp = String(Math.floor(Date.now() / 1_000));
      const signature = signSimulatorActivity(
        simulatorSecret,
        timestamp,
        rawBody,
      );
      const response = await fetch(`${url}/signed-webhook`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          [simulatorTimestampHeader]: timestamp,
          [simulatorSignatureHeader]: signature,
        },
        body: rawBody,
      });

      expect(response.status).toBe(204);
    } finally {
      await application.close();
    }
  });
});
