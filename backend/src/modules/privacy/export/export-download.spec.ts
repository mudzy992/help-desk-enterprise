/**
 * W3.49 (`BA-privacy-06`): `openDownload` end to end, without a database.
 *
 * The integration spec proves the counters and the audit rows against PostgreSQL,
 * but it only runs with `PRIVACY_IT_DATABASE_URL`. This one keeps the *plumbing*
 * honest on every `npm test`: a real encrypted `.hdx` file, the real cipher, the
 * real tracker, and a fake prisma that only records what was written. A stream that
 * is never fed (no `source.pipe(decrypt)`) makes the first test hang, which is
 * exactly the failure that escaped into CI once.
 */
import { createWriteStream, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { Readable } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { createExportEncryptStream, readExportMasterKey } from './export-cipher';
import { PrivacyExportService } from './export.service';

const keyEnv = (): NodeJS.ProcessEnv => ({ PRIVACY_EXPORT_KEY: 'unit-export-key-0123456789' }) as unknown as NodeJS.ProcessEnv;
const actor = (id: string) => ({ principal: { subjectId: id }, requestId: 'req-1', sessionId: null }) as never;

type Written = { action: string; metadata: Record<string, unknown> };

class FakeExportPrisma {
  readonly audits: Written[] = [];
  readonly columns = { downloadAttempts: 0, downloadCount: 0, lastDownloadAt: null as Date | null, lastDeliveredAt: null as Date | null };
  row: Record<string, unknown> = {};
  readonly privacyExport = {
    findUnique: async () => this.row,
    update: async (input: { data: Record<string, unknown> }) => {
      if ('downloadAttempts' in input.data) this.columns.downloadAttempts += 1;
      if ('downloadCount' in input.data) this.columns.downloadCount += 1;
      return { downloadAttempts: this.columns.downloadAttempts, downloadCount: this.columns.downloadCount };
    },
  };
  readonly auditLog = {
    findFirst: async () => null,
    create: async (input: { data: { action: string; metadata: Record<string, unknown> } }) => {
      this.audits.push({ action: input.data.action, metadata: input.data.metadata });
    },
  };
  async $executeRaw(): Promise<number> {
    return 0;
  }
  async $queryRaw(): Promise<unknown[]> {
    return [];
  }
  async $transaction<T>(run: (tx: FakeExportPrisma) => Promise<T>): Promise<T> {
    return run(this);
  }
}

describe('W3.49 export download', () => {
  let root: string;
  let id: string;

  beforeAll(async () => {
    process.env.PRIVACY_EXPORT_KEY = 'unit-export-key-0123456789';
    root = mkdtempSync(path.join(tmpdir(), 'export-download-'));
    id = 'exp1';
    await pipeline(
      Readable.from([Buffer.from('lični podaci subjekta')]),
      createExportEncryptStream(readExportMasterKey(keyEnv())!),
      createWriteStream(path.join(root, `${id}.hdx`)),
    );
  });

  afterAll(() => {
    rmSync(root, { recursive: true, force: true });
  });

  const serviceFor = (prisma: FakeExportPrisma): PrivacyExportService =>
    new PrivacyExportService(
      prisma as never,
      { load: async () => ({ exportLinkValidDays: 7 }) } as never,
      { remove: async () => undefined } as never,
      root,
      { exportBuild: async () => undefined } as never,
    );

  const readable = (overrides: Record<string, unknown> = {}) => ({
    id,
    status: 'READY',
    expiresAt: new Date(Date.now() + 86_400_000),
    requestedByUserId: 'dpo',
    subjectUserId: 'subject',
    downloadCount: 0,
    ...overrides,
  });

  it('feeds the cipher, delivers the bytes and records attempt then delivery', async () => {
    const prisma = new FakeExportPrisma();
    prisma.row = readable();
    const service = serviceFor(prisma);
    const { stream, whenSettled, filename } = await service.openDownload(id, actor('dpo'));
    expect(filename).toContain(id);
    // The attempt exists before a single byte was read.
    expect(prisma.audits.map((entry) => entry.action)).toEqual(['privacy.export.download_attempted']);
    const parts: Buffer[] = [];
    for await (const chunk of stream) parts.push(chunk as Buffer);
    await whenSettled();
    expect(Buffer.concat(parts).toString()).toBe('lični podaci subjekta');
    expect(prisma.audits.map((entry) => entry.action)).toEqual([
      'privacy.export.download_attempted',
      'privacy.export.downloaded',
    ]);
    expect(prisma.audits[1].metadata).toMatchObject({ download: 1, bytes: Buffer.byteLength('lični podaci subjekta') });
    expect(prisma.columns).toMatchObject({ downloadAttempts: 1, downloadCount: 1 });
  });

  it('records a missing file as a failed attempt, not as a download', async () => {
    const prisma = new FakeExportPrisma();
    prisma.row = readable({ id: 'missing' });
    const service = serviceFor(prisma);
    await expect(service.openDownload('missing', actor('dpo'))).rejects.toMatchObject({ code: 'EXPORT_EXPIRED' });
    expect(prisma.audits.map((entry) => entry.action)).toEqual([
      'privacy.export.download_attempted',
      'privacy.export.download_failed',
    ]);
    expect(prisma.audits[1].metadata).toMatchObject({ reason: 'file_missing', bytes: 0, download: 1 });
    expect(prisma.columns.downloadCount).toBe(0);
  });

  it('records an aborted delivery when the consumer goes away', async () => {
    const prisma = new FakeExportPrisma();
    prisma.row = readable();
    const service = serviceFor(prisma);
    const { stream, whenSettled } = await service.openDownload(id, actor('dpo'));
    stream.destroy();
    await whenSettled();
    expect(prisma.audits.map((entry) => entry.action)).toEqual([
      'privacy.export.download_attempted',
      'privacy.export.download_failed',
    ]);
    expect(prisma.audits[1].metadata).toMatchObject({ reason: 'client_aborted' });
    expect(prisma.columns.downloadCount).toBe(0);
  });

  it('records a truncated ciphertext as a decryption failure', async () => {
    const prisma = new FakeExportPrisma();
    const corruptId = 'corrupt';
    const file = path.join(root, `${corruptId}.hdx`);
    const encrypted = readFileSync(path.join(root, `${id}.hdx`));
    writeFileSync(file, encrypted.subarray(0, encrypted.length - 20));
    prisma.row = readable({ id: corruptId });
    const service = serviceFor(prisma);
    const { stream, whenSettled } = await service.openDownload(corruptId, actor('dpo'));
    const drain = (async () => {
      for await (const chunk of stream) void chunk;
    })();
    await expect(drain).rejects.toThrow();
    await whenSettled();
    expect(prisma.audits.map((entry) => entry.action)).toEqual([
      'privacy.export.download_attempted',
      'privacy.export.download_failed',
    ]);
    expect(prisma.audits[1].metadata).toMatchObject({ reason: 'decrypt_failed' });
    expect(prisma.columns.downloadCount).toBe(0);
  });

  it('refuses another requester before writing any attempt', async () => {
    const prisma = new FakeExportPrisma();
    prisma.row = readable({ requestedByUserId: 'someone-else' });
    const service = serviceFor(prisma);
    await expect(service.openDownload(id, actor('dpo'))).rejects.toMatchObject({ code: 'FORBIDDEN' });
    expect(prisma.audits).toEqual([]);
    expect(prisma.columns.downloadAttempts).toBe(0);
  });
});
