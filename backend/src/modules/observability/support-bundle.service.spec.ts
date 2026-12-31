import { createHash } from 'node:crypto';
import { Readable } from 'node:stream';
import { SupportBundleService } from './support-bundle.service';
import { buildSupportBundleArchive } from './build-support-bundle-archive';
import { recordSupportBundleAudit } from './record-support-bundle-audit';
import { observabilityErrorCodes } from './observability.constants';
import { ObservabilityError } from './observability.error';
import type { SupportBundleConfiguration } from './observability.types';
import { supportBundleGenerationLimits } from './support-bundle.limits';
import { applicationSettings } from '../settings/definitions/application-settings';
import { createSettingsRegistry } from '../settings/registry/create-settings-registry';

const testSettingsRegistry = createSettingsRegistry(applicationSettings);
const testAuditSelection = {
  fromDate: '2020-01-01',
  throughDate: '2020-01-02',
  organizationalUnitId: null,
} as const;

jest.mock('./build-support-bundle-archive', () => ({
  buildSupportBundleArchive: jest.fn(),
}));
jest.mock('./record-support-bundle-audit', () => ({
  recordSupportBundleAudit: jest.fn(),
}));

describe('SupportBundleService baseline safety', () => {
  beforeEach(() => {
    jest.clearAllMocks();
    jest.mocked(buildSupportBundleArchive).mockReset();
    jest.mocked(recordSupportBundleAudit).mockReset();
  });

  it('uses the capped 24-hour window at the recent-log request boundary', () => {
    const streamSince = jest.fn();
    const service = new SupportBundleService(
      {} as never,
      {} as never,
      {} as never,
      {} as never,
      { streamSince } as never,
      {} as never,
      {} as never,
      {} as never,
      testSettingsRegistry,
    );
    const configuration: SupportBundleConfiguration = {
      supportBundleEnabled: true,
      includeConfigSnapshot: false,
      includeRecentLogs: true,
      includeAuditExport: false,
      recentLogsMinutes: 24 * 60,
    };
    const generatedAt = new Date('2026-10-29T12:00:00.000Z');
    const transaction = {};
    const signal = new AbortController().signal;
    const serviceWithStream = service as unknown as {
      streamRecentLogs: (
        configuration: SupportBundleConfiguration,
        generatedAt: Date,
        transaction: unknown,
        signal: AbortSignal,
      ) => Readable;
    };

    serviceWithStream.streamRecentLogs(
      configuration,
      generatedAt,
      transaction,
      signal,
    );

    expect(streamSince).toHaveBeenCalledWith(
      new Date(generatedAt.getTime() - 24 * 60 * 60 * 1_000),
      transaction,
      signal,
    );
  });

  it('rejects concurrent work before loading export configuration', async () => {
    const load = jest.fn();
    const consumeRateLimit = jest.fn();
    const admission = {
      acquire: jest.fn().mockRejectedValue(
        new ObservabilityError(observabilityErrorCodes.busy, 12),
      ),
    };
    const service = new SupportBundleService(
      { $transaction: jest.fn() } as never,
      {} as never,
      emptyAuditLogService() as never,
      { load } as never,
      { setRetentionDays: jest.fn(), prepareSnapshot: jest.fn() } as never,
      { ...admission, consumeRateLimit } as never,
      {} as never,
      {} as never,
      testSettingsRegistry,
    );

    await expect(
      service.createArchive({ actorUserId: 'super-admin', requestId: 'request-busy',
        scope: ['audit'],
        auditSelection: testAuditSelection,
      }),
    ).rejects.toMatchObject({
      code: observabilityErrorCodes.busy,
      retryAfterSeconds: 12,
    });
    expect(load).not.toHaveBeenCalled();
    expect(consumeRateLimit).not.toHaveBeenCalled();
  });

  it('does not charge the rate quota when support-bundle export is disabled', async () => {
    const release = jest.fn().mockResolvedValue(undefined);
    const consumeRateLimit = jest.fn();
    const service = new SupportBundleService(
      { $transaction: jest.fn() } as never,
      {} as never,
      emptyAuditLogService() as never,
      {
        load: jest.fn().mockResolvedValue({
          ...configuration(),
          supportBundleEnabled: false,
        }),
      } as never,
      { setRetentionDays: jest.fn(), prepareSnapshot: jest.fn() } as never,
      {
        acquire: jest.fn().mockResolvedValue({
          signal: new AbortController().signal,
          release,
        }),
        consumeRateLimit,
      } as never,
      {} as never,
      {} as never,
      testSettingsRegistry,
    );

    await expect(
      service.createArchive({ actorUserId: 'super-admin', requestId: 'request-disabled',
        scope: ['audit'],
        auditSelection: testAuditSelection,
      }),
    ).rejects.toMatchObject({ code: observabilityErrorCodes.disabled });
    expect(consumeRateLimit).not.toHaveBeenCalled();
    expect(release).toHaveBeenCalledTimes(1);
    expect(buildSupportBundleArchive).not.toHaveBeenCalled();
  });

  it('does not start snapshot, log, transaction, or archive work when frequency admission rejects', async () => {
    const transaction = jest.fn();
    const prepareSnapshot = jest.fn();
    const getPublicSettings = jest.fn();
    const getPrivateSettings = jest.fn();
    const release = jest.fn().mockResolvedValue(undefined);
    const acquire = jest.fn().mockResolvedValue({
      signal: new AbortController().signal,
      release,
    });
    const consumeRateLimit = jest
      .fn()
      .mockRejectedValue(
        new ObservabilityError(observabilityErrorCodes.rateLimited, 60),
      );
    const service = new SupportBundleService(
      { $transaction: transaction } as never,
      { getPublicSettings, getPrivateSettings } as never,
      emptyAuditLogService() as never,
      {
        load: jest.fn().mockResolvedValue({
          ...configuration(),
          includeConfigSnapshot: true,
          includeRecentLogs: true,
        }),
      } as never,
      { setRetentionDays: jest.fn(), prepareSnapshot } as never,
      { acquire, consumeRateLimit } as never,
      {} as never,
      {} as never,
      testSettingsRegistry,
    );

    await expect(
      service.createArchive({ actorUserId: 'super-admin', requestId: 'request-2',
        scope: ['audit'],
        auditSelection: testAuditSelection,
      }),
    ).rejects.toMatchObject({
      code: observabilityErrorCodes.rateLimited,
      retryAfterSeconds: 60,
    });
    expect(acquire).toHaveBeenCalledTimes(1);
    expect(consumeRateLimit).toHaveBeenCalledWith('super-admin');
    expect(release).toHaveBeenCalledTimes(1);
    expect(prepareSnapshot).not.toHaveBeenCalled();
    expect(getPublicSettings).not.toHaveBeenCalled();
    expect(getPrivateSettings).not.toHaveBeenCalled();
    expect(transaction).not.toHaveBeenCalled();
    expect(buildSupportBundleArchive).not.toHaveBeenCalled();
  });

  it('holds admission through archive delivery cleanup and releases it exactly once', async () => {
    const archive = {
      fileName: 'support-bundle-admitted.zip',
      contentType: 'application/zip',
      stream: Readable.from([]),
      cleanup: jest.fn().mockResolvedValue(undefined),
    };
    const release = jest.fn().mockResolvedValue(undefined);
    const prisma = {
      $transaction: jest.fn(
        async (work: (transaction: unknown) => Promise<unknown>) => work({}),
      ),
    };
    jest.mocked(buildSupportBundleArchive).mockResolvedValue(archive);
    jest.mocked(recordSupportBundleAudit).mockResolvedValue(undefined);
    const service = new SupportBundleService(
      prisma as never,
      {} as never,
      emptyAuditLogService() as never,
      { load: jest.fn().mockResolvedValue(configuration()) } as never,
      { setRetentionDays: jest.fn() } as never,
      {
        acquire: jest.fn().mockResolvedValue({
          signal: new AbortController().signal,
          release,
        }),
        consumeRateLimit: jest.fn().mockResolvedValue(undefined),
      } as never,
      {} as never,
      {} as never,
      testSettingsRegistry,
    );

    const result = await service.createArchive({
      actorUserId: 'super-admin',
      requestId: 'request-3',
  scope: ['audit'],
        auditSelection: testAuditSelection,
});
    expect(release).not.toHaveBeenCalled();
    await result.cleanup();
    await result.cleanup();

    expect(archive.cleanup).toHaveBeenCalledTimes(1);
    expect(release).toHaveBeenCalledTimes(1);
  });

  it('releases admission even if archive cleanup fails', async () => {
    const cleanup = jest.fn().mockRejectedValue(new Error('filesystem cleanup failed'));
    const release = jest.fn().mockResolvedValue(undefined);
    jest.mocked(buildSupportBundleArchive).mockResolvedValue({
      fileName: 'support-bundle-cleanup-error.zip',
      contentType: 'application/zip',
      stream: Readable.from([]),
      cleanup,
    });
    jest.mocked(recordSupportBundleAudit).mockResolvedValue(undefined);
    const service = new SupportBundleService(
      {
        $transaction: jest.fn(
          async (work: (transaction: unknown) => Promise<unknown>) => work({}),
        ),
      } as never,
      {} as never,
      emptyAuditLogService() as never,
      { load: jest.fn().mockResolvedValue(configuration()) } as never,
      { setRetentionDays: jest.fn() } as never,
      {
        acquire: jest.fn().mockResolvedValue({
          signal: new AbortController().signal,
          release,
        }),
        consumeRateLimit: jest.fn().mockResolvedValue(undefined),
      } as never,
      {} as never,
      {} as never,
      testSettingsRegistry,
    );

    const result = await service.createArchive({
      actorUserId: 'super-admin',
      requestId: 'request-cleanup-failure',
  scope: ['audit'],
        auditSelection: testAuditSelection,
});
    await expect(result.cleanup()).rejects.toThrow('filesystem cleanup failed');
    expect(release).toHaveBeenCalledTimes(1);
  });

  it('returns on the duration deadline while a pre-archive dependency is stalled', async () => {
    jest.useFakeTimers();
    try {
      let markLoadStarted!: () => void;
      const loadStarted = new Promise<void>((resolve) => {
        markLoadStarted = resolve;
      });
      const release = jest.fn().mockResolvedValue(undefined);
      const acquire = jest.fn().mockResolvedValue({
        signal: new AbortController().signal,
        release,
      });
      const consumeRateLimit = jest.fn();
      const service = new SupportBundleService(
        { $transaction: jest.fn() } as never,
        {} as never,
        emptyAuditLogService() as never,
        {
          load: jest.fn(() => {
            markLoadStarted();
            return new Promise(() => undefined);
          }),
        } as never,
        { setRetentionDays: jest.fn() } as never,
        { acquire, consumeRateLimit } as never,
        {} as never,
        {} as never,
        testSettingsRegistry,
      );
      const pending = service.createArchive({
        actorUserId: 'super-admin',
        requestId: 'request-stalled-load',
  scope: ['audit'],
        auditSelection: testAuditSelection,
});
      const observed = pending.then(
        () => null,
        (error: unknown) => error,
      );
      await loadStarted;
      await jest.advanceTimersByTimeAsync(
        supportBundleGenerationLimits.maximumDurationMs,
      );

      await expect(observed).resolves.toMatchObject({
        code: observabilityErrorCodes.timedOut,
      });
      expect(acquire).toHaveBeenCalledTimes(1);
      expect(consumeRateLimit).not.toHaveBeenCalled();
      expect(release).toHaveBeenCalledTimes(1);
    } finally {
      jest.useRealTimers();
    }
  });

  it('aborts generation and returns a bounded timeout error', async () => {
    jest.useFakeTimers();
    try {
      let markBuildStarted!: () => void;
      const buildStarted = new Promise<void>((resolve) => {
        markBuildStarted = resolve;
      });
      const buildMock = jest.mocked(buildSupportBundleArchive);
      buildMock.mockImplementation(
        ({ signal }) =>
          new Promise((_resolve, reject) => {
            signal?.addEventListener(
              'abort',
              () => reject(signal.reason),
              { once: true },
            );
            markBuildStarted();
          }),
      );
      const release = jest.fn().mockResolvedValue(undefined);
      const service = new SupportBundleService(
        {
          $transaction: jest.fn(
            async (work: (transaction: unknown) => Promise<unknown>) => work({}),
          ),
        } as never,
        {} as never,
        emptyAuditLogService() as never,
        { load: jest.fn().mockResolvedValue(configuration()) } as never,
        { setRetentionDays: jest.fn() } as never,
        {
          acquire: jest.fn().mockResolvedValue({
            signal: new AbortController().signal,
            release,
          }),
          consumeRateLimit: jest.fn().mockResolvedValue(undefined),
        } as never,
        {} as never,
        {} as never,
        testSettingsRegistry,
      );
      const pending = service.createArchive({
        actorUserId: 'super-admin',
        requestId: 'request-timeout',
  scope: ['audit'],
        auditSelection: testAuditSelection,
});
      const observed = pending.then(
        () => null,
        (error: unknown) => error,
      );
      await buildStarted;
      await jest.advanceTimersByTimeAsync(
        supportBundleGenerationLimits.maximumDurationMs,
      );
      await expect(observed).resolves.toMatchObject({
        code: observabilityErrorCodes.timedOut,
      });
      expect(release).toHaveBeenCalledTimes(1);
    } finally {
      jest.useRealTimers();
    }
  });

  it('cleans the archive and releases admission when the success audit outlives the deadline', async () => {
    jest.useFakeTimers();
    try {
      const cleanup = jest.fn().mockResolvedValue(undefined);
      const release = jest.fn().mockResolvedValue(undefined);
      jest.mocked(buildSupportBundleArchive).mockResolvedValue({
        fileName: 'support-bundle-timeout.zip',
        contentType: 'application/zip',
        stream: Readable.from([]),
        cleanup,
      });
      let markAuditStarted!: () => void;
      const auditStarted = new Promise<void>((resolve) => {
        markAuditStarted = resolve;
      });
      jest.mocked(recordSupportBundleAudit).mockImplementation(() => {
        markAuditStarted();
        return new Promise<void>(() => undefined);
      });
      const service = new SupportBundleService(
        {
          $transaction: jest.fn(
            async (work: (transaction: unknown) => Promise<unknown>) => work({}),
          ),
        } as never,
        {} as never,
        emptyAuditLogService() as never,
        { load: jest.fn().mockResolvedValue(configuration()) } as never,
        { setRetentionDays: jest.fn() } as never,
        {
          acquire: jest.fn().mockResolvedValue({
            signal: new AbortController().signal,
            release,
          }),
          consumeRateLimit: jest.fn().mockResolvedValue(undefined),
        } as never,
        {} as never,
        {} as never,
        testSettingsRegistry,
      );
      const pending = service.createArchive({
        actorUserId: 'super-admin',
        requestId: 'request-audit-timeout',
  scope: ['audit'],
        auditSelection: testAuditSelection,
});
      const observed = pending.then(
        () => null,
        (error: unknown) => error,
      );
      await auditStarted;

      await jest.advanceTimersByTimeAsync(
        supportBundleGenerationLimits.maximumDurationMs,
      );
      await expect(observed).resolves.toMatchObject({
        code: observabilityErrorCodes.timedOut,
      });
      expect(cleanup).toHaveBeenCalledTimes(1);
      expect(release).toHaveBeenCalledTimes(1);
    } finally {
      jest.useRealTimers();
    }
  });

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

    const release = jest.fn().mockResolvedValue(undefined);
    const service = new SupportBundleService(
      prisma as never,
      {} as never,
      emptyAuditLogService() as never,
      { load: jest.fn().mockResolvedValue(configuration()) } as never,
      { setRetentionDays: jest.fn() } as never,
      {
        acquire: jest.fn().mockResolvedValue({
          signal: new AbortController().signal,
          release,
        }),
        consumeRateLimit: jest.fn().mockResolvedValue(undefined),
      } as never,
      {} as never,
      {} as never,
      testSettingsRegistry,
    );

    await expect(
      service.createArchive({ actorUserId: 'super-admin', requestId: 'request-1',
        scope: ['audit'],
        auditSelection: testAuditSelection,
      }),
    ).rejects.toThrow('audit write failed');
    expect(buildSupportBundleArchive).toHaveBeenCalledTimes(1);
    expect(recordSupportBundleAudit).toHaveBeenCalledTimes(1);
    expect(cleanup).toHaveBeenCalledTimes(1);
    expect(release).toHaveBeenCalledTimes(1);
  });
});

function configuration() {
  return {
    supportBundleEnabled: true,
    includeConfigSnapshot: false,
    includeRecentLogs: false,
    includeAuditExport: true,
    recentLogsMinutes: 60,
  };
}

function emptyAuditLogService() {
  const from = new Date('2020-01-01T00:00:00.000Z');
  const until = new Date('2020-01-03T00:00:00.000Z');
  const summary = {
    recordCount: 0,
    serializedBytes: 3,
    sha256: createHash('sha256').update('[]\n').digest('hex'),
    integrity: {
      status: 'verified',
      verification: 'selected-record-hashes',
      chainContinuity: 'not-verified-for-filtered-snapshot',
      checkedRecordCount: 0,
      sealedRecordCount: 0,
    },
  } as const;
  return {
    resolveSupportBundleSnapshotQuery: jest.fn().mockResolvedValue({
      from,
      until,
      organizationalUnitIds: null,
      includeGlobalRecords: true,
    }),
    prepareSupportBundleSnapshot: jest.fn().mockResolvedValue(summary),
    streamSupportBundleSnapshotJson: jest
      .fn()
      .mockReturnValue(Readable.from(['[]\n'])),
  };
}
