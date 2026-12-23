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
import {
  createSelectiveRawBodyJsonParser,
  createUrlencodedBodyParser,
} from '../request-context/selective-raw-body-parser';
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
  healthRequestsPerWindow: 1,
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

  @Post('ordinary-json')
  ordinaryJson(
    @Req() request: RawBodyRequest,
    @Res() response: Response,
  ): void {
    response.status(200).json({
      body: request.body,
      rawBodyPresent: request.rawBody !== undefined,
    });
  }

  @Post('integrations/teams/messages')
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
      response.status(200).json({ rawBody: request.rawBody?.toString('utf8') ?? null });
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
    { bodyParser: false, logger: false },
  );
  application.getHttpAdapter().getInstance().set('trust proxy', true);
  mountGlobalHttpRateLimitIngress(
    application,
    application.get(GlobalHttpRateLimitMiddleware),
  );
  // Match main.ts: parsers follow the shared ingress limiter; only the exact
  // signed webhook route retains the parser's raw input buffer.
  application.use(createSelectiveRawBodyJsonParser());
  application.use(createUrlencodedBodyParser());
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

  it('retains raw JSON bytes only for the signed Teams webhook path', async () => {
    const { application, url } = await createApplication();
    try {
      const ordinaryBody = '{"safe":"parsed-only"}';
      const ordinary = await fetch(`${url}/ordinary-json`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'X-Forwarded-For': '203.0.113.10',
        },
        body: ordinaryBody,
      });
      expect(ordinary.status).toBe(200);
      await expect(ordinary.json()).resolves.toEqual({
        body: { safe: 'parsed-only' },
        rawBodyPresent: false,
      });

      const signedBody = '{ "activity" : "keep exact bytes" }';
      const signedTimestamp = String(Math.floor(Date.now() / 1_000));
      const signedSignature = signSimulatorActivity(
        simulatorSecret,
        signedTimestamp,
        signedBody,
      );
      const signed = await fetch(`${url}/integrations/teams/messages`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'X-Forwarded-For': '203.0.113.11',
          [simulatorTimestampHeader]: signedTimestamp,
          [simulatorSignatureHeader]: signedSignature,
        },
        body: signedBody,
      });
      expect(signed.status).toBe(200);
      await expect(signed.json()).resolves.toEqual({ rawBody: signedBody });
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
      const response = await fetch(`${url}/integrations/teams/messages`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          [simulatorTimestampHeader]: timestamp,
          [simulatorSignatureHeader]: signature,
        },
        body: rawBody,
      });

      expect(response.status).toBe(200);
      await expect(response.json()).resolves.toEqual({ rawBody });
    } finally {
      await application.close();
    }
  });
});
