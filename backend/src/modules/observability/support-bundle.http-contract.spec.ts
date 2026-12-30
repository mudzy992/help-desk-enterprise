import type {
  CanActivate,
  ExecutionContext,
  INestApplication,
} from "@nestjs/common";
import { Test } from "@nestjs/testing";
import { AddressInfo } from "node:net";
import { Readable } from "node:stream";
import { configureApplicationCors } from "../../common/cors/configure-application-cors";
import { RoleGuard } from "../authorization/role.guard";
import { SessionAuthenticationGuard } from "../authentication/session-authentication.guard";
import { SESSION_COOKIE_NAME } from "../authentication/session-cookie";
import type { SupportBundleExportArchive } from "./observability.types";
import { SupportBundleController } from "./support-bundle.controller";
import { SupportBundleService } from "./support-bundle.service";

const applicationOrigin = "https://desk.example.test";
const foreignOrigin = "https://desk.example.test.attacker.invalid";
const sessionToken = "support-bundle-http-contract-session";
const requestId = "5f7d9c7a-50fc-4ee7-98ac-f03b5cf89e35";
const requestPath = "/support-bundle/requests";
const approvePath = `${requestPath}/${requestId}/approve`;
const downloadPath = `${requestPath}/${requestId}/download`;

const service = {
  listOpenExportRequests: jest.fn(),
  requestExport: jest.fn(),
  approveExport: jest.fn(),
  downloadApprovedExport: jest.fn(),
};

const verifySession = jest.fn();
const loadPrincipal = jest.fn();
const sessionGuard = new SessionAuthenticationGuard(
  { verify: verifySession } as never,
  { load: loadPrincipal } as never,
);
const allowAuthorizedSuperAdmin: CanActivate = {
  canActivate: (_context: ExecutionContext) => true,
};

let application: INestApplication | undefined;
let applicationUrl = "";
const originalCorsOrigin = process.env.CORS_ORIGIN;

function resetMocks(): void {
  verifySession.mockReset().mockResolvedValue({
    subjectId: "support-bundle-super-admin",
    sessionId: "support-bundle-session-id",
    jti: "support-bundle-session-jti",
  });
  loadPrincipal.mockReset().mockResolvedValue({
    subjectId: "support-bundle-super-admin",
    email: "support-bundle-super-admin@example.test",
    displayName: "Support Bundle SuperAdmin",
    isActive: true,
    isLocalOnly: true,
    mustChangePassword: false,
    entraObjectId: null,
    directoryObjectGuid: null,
    roleKeys: ["SUPER_ADMIN"],
    groupIds: [],
    homeOrganizationalUnitId: null,
    assignments: [],
    authzVersion: 0,
  });
  service.listOpenExportRequests.mockReset().mockResolvedValue([]);
  service.requestExport.mockReset().mockResolvedValue({ id: requestId });
  service.approveExport
    .mockReset()
    .mockResolvedValue({ id: requestId, status: "APPROVED" });
  service.downloadApprovedExport.mockReset();
}

function archive(): {
  readonly value: SupportBundleExportArchive;
  readonly recordDeliveryStarted: jest.Mock;
  readonly recordDeliveryOutcome: jest.Mock;
  readonly cleanup: jest.Mock;
} {
  const recordDeliveryStarted = jest.fn().mockResolvedValue(undefined);
  const recordDeliveryOutcome = jest.fn().mockResolvedValue(undefined);
  const cleanup = jest.fn().mockResolvedValue(undefined);
  return {
    value: {
      fileName: "support-bundle-http-contract.zip",
      contentType: "application/zip",
      stream: Readable.from([Buffer.from("explicit post export")]),
      cleanup,
      recordDeliveryStarted,
      recordDeliveryOutcome,
    },
    recordDeliveryStarted,
    recordDeliveryOutcome,
    cleanup,
  };
}

async function cookieRequest(
  path: string,
  init: RequestInit = {},
  origin: string | null = null,
): Promise<Response> {
  const headers = new Headers(init.headers);
  headers.set("Cookie", `${SESSION_COOKIE_NAME}=${sessionToken}`);
  if (origin === null) headers.delete("Origin");
  else headers.set("Origin", origin);
  return fetch(`${applicationUrl}${path}`, { ...init, headers });
}

async function postWithOrigin(
  path: string,
  body: unknown,
  origin: string | null,
): Promise<Response> {
  return cookieRequest(
    path,
    {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    },
    origin,
  );
}

beforeAll(async () => {
  process.env.CORS_ORIGIN = applicationOrigin;
  resetMocks();
  const moduleRef = await Test.createTestingModule({
    controllers: [SupportBundleController],
    providers: [{ provide: SupportBundleService, useValue: service }],
  })
    .overrideGuard(SessionAuthenticationGuard)
    .useValue(sessionGuard)
    .overrideGuard(RoleGuard)
    .useValue(allowAuthorizedSuperAdmin)
    .compile();
  application = moduleRef.createNestApplication({ logger: false });
  configureApplicationCors(application);
  await application.listen(0, "127.0.0.1");
  const address = application.getHttpServer().address() as AddressInfo | null;
  if (address === null || typeof address === "string") {
    throw new Error(
      "expected a TCP listen address for the support-bundle HTTP contract",
    );
  }
  applicationUrl = `http://127.0.0.1:${address.port}`;
});

afterAll(async () => {
  if (application !== undefined) await application.close();
  if (originalCorsOrigin === undefined) delete process.env.CORS_ORIGIN;
  else process.env.CORS_ORIGIN = originalCorsOrigin;
});

beforeEach(resetMocks);

describe("W9.22 support-bundle HTTP read, prefetch, and CSRF contract", () => {
  it("serves a prefetch GET as a list read only; GET aliases for commands do not exist", async () => {
    const response = await cookieRequest(requestPath, {
      headers: {
        Purpose: "prefetch",
        "Sec-Purpose": "prefetch",
        "Sec-Fetch-Mode": "no-cors",
        "Sec-Fetch-Dest": "empty",
      },
    });

    expect(response.status).toBe(200);
    expect(response.headers.get("cache-control")).toBe("no-store");
    expect(await response.json()).toEqual([]);
    expect(service.listOpenExportRequests).toHaveBeenCalledTimes(1);
    expect(service.requestExport).not.toHaveBeenCalled();
    expect(service.approveExport).not.toHaveBeenCalled();
    expect(service.downloadApprovedExport).not.toHaveBeenCalled();

    for (const path of ["/support-bundle", approvePath, downloadPath]) {
      const prefetch = await cookieRequest(path, {
        headers: { Purpose: "prefetch", "Sec-Purpose": "prefetch" },
      });
      expect(prefetch.status).toBe(404);
      await prefetch.arrayBuffer();
    }
    expect(service.requestExport).not.toHaveBeenCalled();
    expect(service.approveExport).not.toHaveBeenCalled();
    expect(service.downloadApprovedExport).not.toHaveBeenCalled();
  });

  it("does not run any command for a CORS preflight", async () => {
    for (const path of [requestPath, approvePath, downloadPath]) {
      const response = await fetch(`${applicationUrl}${path}`, {
        method: "OPTIONS",
        headers: {
          Origin: applicationOrigin,
          "Access-Control-Request-Method": "POST",
          "Access-Control-Request-Headers": "content-type,x-step-up-code",
        },
      });
      expect(response.status).toBe(204);
      expect(response.headers.get("access-control-allow-origin")).toBe(
        applicationOrigin,
      );
      expect(response.headers.get("access-control-allow-credentials")).toBe(
        "true",
      );
      await response.arrayBuffer();
    }

    expect(service.requestExport).not.toHaveBeenCalled();
    expect(service.approveExport).not.toHaveBeenCalled();
    expect(service.downloadApprovedExport).not.toHaveBeenCalled();
  });

  it.each([
    [
      "request",
      requestPath,
      { reason: "Investigate a service outage", scope: ["configuration"] },
    ],
    ["approval", approvePath, { scope: ["configuration"] }],
    ["download", downloadPath, undefined],
  ] as const)(
    "rejects the %s POST before its handler when the cookie origin is missing or foreign",
    async (_action, path, body) => {
      for (const origin of [null, foreignOrigin]) {
        const response = await postWithOrigin(path, body, origin);
        expect(response.status).toBe(403);
        expect(await response.json()).toMatchObject({
          code: "FORBIDDEN_ORIGIN",
        });
      }

      expect(service.requestExport).not.toHaveBeenCalled();
      expect(service.approveExport).not.toHaveBeenCalled();
      expect(service.downloadApprovedExport).not.toHaveBeenCalled();
    },
  );

  it("allows the configured origin only on the explicit POST request, approval, and download routes", async () => {
    const request = await postWithOrigin(
      requestPath,
      { reason: "Investigate a service outage", scope: ["configuration"] },
      applicationOrigin,
    );
    expect(request.status).toBe(201);
    expect(service.requestExport).toHaveBeenCalledTimes(1);

    const approval = await postWithOrigin(
      approvePath,
      { scope: ["configuration"] },
      applicationOrigin,
    );
    expect(approval.status).toBe(201);
    expect(service.approveExport).toHaveBeenCalledTimes(1);

    const downloadedArchive = archive();
    service.downloadApprovedExport.mockResolvedValue(downloadedArchive.value);
    const download = await postWithOrigin(
      downloadPath,
      undefined,
      applicationOrigin,
    );
    expect(download.status).toBe(201);
    expect(Buffer.from(await download.arrayBuffer()).toString()).toBe(
      "explicit post export",
    );
    await new Promise<void>((resolve) => setImmediate(resolve));

    expect(service.downloadApprovedExport).toHaveBeenCalledTimes(1);
    expect(downloadedArchive.recordDeliveryStarted).toHaveBeenCalledTimes(1);
    expect(downloadedArchive.recordDeliveryOutcome).toHaveBeenCalledWith(
      expect.objectContaining({ outcome: "downloaded" }),
    );
    expect(downloadedArchive.cleanup).toHaveBeenCalledTimes(1);
  });
});
