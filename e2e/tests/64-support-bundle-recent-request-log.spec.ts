import { randomUUID } from "node:crypto";
import { expect, test } from "@playwright/test";
import JSZip from "jszip";
import { ApiClient } from "../helpers/api-client";
import { readE2EEnvironment } from "../helpers/environment";

test("support bundle includes recent logs from the shared durable store", async () => {
  test.setTimeout(60_000);
  const env = readE2EEnvironment();
  const api = new ApiClient(env.apiUrl, env.baseUrl);
  await api.login(env.superAdminEmail, env.superAdminPassword);

  const requestId = randomUUID();
  const health = await api.request("/health", {
    headers: { "x-request-id": requestId },
  });
  expect(health.ok(), `GET /health returned ${health.status}`).toBe(true);
  await health.arrayBuffer();

  const bundleResponse = await api.request("/support-bundle");
  expect(
    bundleResponse.ok(),
    `GET /support-bundle returned ${bundleResponse.status}`,
  ).toBe(true);
  const archive = await JSZip.loadAsync(
    Buffer.from(await bundleResponse.arrayBuffer()),
  );
  const logsFile = archive.file("recent-logs.jsonl");
  expect(
    logsFile,
    "support bundle must include the recent log export",
  ).not.toBeNull();
  const lines = (await logsFile!.async("string"))
    .split(/\r?\n/u)
    .filter((line) => line.length > 0)
    .map((line) => JSON.parse(line) as Record<string, unknown>);
  expect(lines).toEqual(
    expect.arrayContaining([
      expect.objectContaining({
        requestId,
        context: "RequestMetrics",
      }),
    ]),
  );
});
