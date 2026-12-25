import { Readable } from 'node:stream';
import { SupportBundleService } from './support-bundle.service';
import { buildSupportBundleArchive } from './build-support-bundle-archive';
import { recordSupportBundleAudit } from './record-support-bundle-audit';

jest.mock('./build-support-bundle-archive', () => ({
  buildSupportBundleArchive: jest.fn(),
}));
jest.mock('./record-support-bundle-audit', () => ({
  recordSupportBundleAudit: jest.fn(),
}));

describe('SupportBundleService baseline safety', () => {
  it('does not return an archive when the success-audit write fails', async () => {
    const cleanup = jest.fn().mockResolvedValue(undefined);
    const archive = {
      fileName: 'support-bundle-test.zip',
      contentType: 'application/zip',
      stream: Readable.from([]),
      cleanup,
    };
    const prisma = {
      $transaction: jest.fn(
        async (work: (transaction: unknown) => Promise<unknown>) => work({}),
      ),
    };
    jest.mocked(buildSupportBundleArchive).mockResolvedValue(archive);
    jest
      .mocked(recordSupportBundleAudit)
      .mockRejectedValue(new Error('audit write failed'));

    const service = new SupportBundleService(
      prisma as never,
      {} as never,
      {} as never,
      { load: jest.fn().mockResolvedValue(configuration()) } as never,
      { setRetentionDays: jest.fn() } as never,
    );

    await expect(
      service.createArchive({ actorUserId: 'super-admin', requestId: 'request-1' }),
    ).rejects.toThrow('audit write failed');
    expect(buildSupportBundleArchive).toHaveBeenCalledTimes(1);
    expect(recordSupportBundleAudit).toHaveBeenCalledTimes(1);
    expect(cleanup).toHaveBeenCalledTimes(1);
  });
});

function configuration() {
  return {
    auditRetentionDays: 90,
    requestLogRetentionDays: 14,
    supportBundleEnabled: true,
    includeConfigSnapshot: false,
    includeRecentLogs: false,
    includeAuditExport: false,
    recentLogsMinutes: 60,
  };
}
