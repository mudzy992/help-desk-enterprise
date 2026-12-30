import { Readable } from 'node:stream';
import { auditLogActions } from '../audit-log/audit-log.constants';
import { recordAuditEntry } from '../audit-log/record-audit-entry';
import { stepUpPurposes } from '../security/step-up-purposes';
import { SupportBundleService } from './support-bundle.service';
import { observabilityErrorCodes } from './observability.constants';
import { supportBundleExportPolicy } from './support-bundle-export-policy';
import type { SupportBundleExportRequestRecord } from './support-bundle-export-request.types';
import type { SupportBundleArchive, SupportBundleConfiguration } from './observability.types';
import { getAuditWriterDouble } from '../../test-support/audit-writer-double';
import { applicationSettings } from '../settings/definitions/application-settings';
import { createSettingsRegistry } from '../settings/registry/create-settings-registry';

const testSettingsRegistry = createSettingsRegistry(applicationSettings);

jest.mock('../audit-log/record-audit-entry', () => {
  const { createAuditWriterDouble } = jest.requireActual('../../test-support/audit-writer-double');
  return {
    recordAuditEntry: jest.fn(
      createAuditWriterDouble(
        'supportBundleExport',
        jest.requireActual('../audit-log/record-audit-entry').recordAuditEntry,
      ).run,
    ),
  };
});

const now = new Date('2026-10-29T12:00:00.000Z');
const requestId = '4a7e8921-e31d-4c03-9360-3c1f65d64650';
const auditSelection = {
  fromDate: '2026-10-01',
  throughDate: '2026-10-29',
  organizationalUnitId: null,
} as const;

function configuration(
  overrides: Partial<SupportBundleConfiguration> = {},
): SupportBundleConfiguration {
  return {
    auditRetentionDays: 90,
    requestLogRetentionDays: 14,
    supportBundleEnabled: true,
    includeConfigSnapshot: true,
    includeRecentLogs: true,
    includeAuditExport: true,
    recentLogsMinutes: 60,
    ...overrides,
  };
}

function record(
  overrides: Partial<SupportBundleExportRequestRecord> = {},
): SupportBundleExportRequestRecord {
  return {
    id: requestId,
    status: 'PENDING_APPROVAL',
    requestedByUserId: 'requester-1',
    reason: 'Investigate a production outage',
    scope: ['audit', 'configuration'],
    auditSelection,
    createdAt: now.toISOString(),
    createdAtMs: now.getTime(),
    expiresAtMs: now.getTime() + supportBundleExportPolicy.requestValidityMs,
    ...overrides,
  };
}

function createHarness(initialRecord: SupportBundleExportRequestRecord | null = null) {
  const events: string[] = [];
  let state = initialRecord;
  const store = {
    create: jest.fn(async (created: SupportBundleExportRequestRecord) => {
      events.push('create');
      state = created;
    }),
    get: jest.fn(async () => state),
    listOpen: jest.fn(async () => (state === null ? [] : [state])),
    transition: jest.fn(
      async (input: {
        readonly requestId: string;
        readonly expectedStatus: string;
        readonly nextStatus: string;
        readonly patch?: Readonly<Record<string, string | number | readonly string[]>>;
      }) => {
        events.push(`transition:${input.nextStatus}`);
        if (state === null || state.status !== input.expectedStatus) {
          throw new Error('unexpected test transition');
        }
        state = {
          ...state,
          ...input.patch,
          status: input.nextStatus,
        } as SupportBundleExportRequestRecord;
        return state;
      },
    ),
  };
  const stepUpPolicy = {
    assertConfirmed: jest.fn().mockResolvedValue('totp'),
  };
  const configurationLoader = {
    load: jest.fn().mockResolvedValue(configuration()),
  };
  jest.mocked(recordAuditEntry).mockImplementation(async (client, input) => {
    events.push('audit');
    await getAuditWriterDouble('supportBundleExport')!.run(client, input as never);
  });
  const service = new SupportBundleService(
    {} as never,
    {} as never,
    { streamSnapshotExportJson: jest.fn().mockReturnValue(Readable.from([])) } as never,
    configurationLoader as never,
    {} as never,
    {} as never,
    stepUpPolicy as never,
    store as never,
    testSettingsRegistry,
  );
  return { service, store, stepUpPolicy, configurationLoader, events, state: () => state };
}

describe('SupportBundleService four-eyes export flow (W9.18)', () => {
  beforeEach(() => {
    jest.clearAllMocks();
    getAuditWriterDouble('supportBundleExport')?.reset();
  });

  it('requires a normalized reason and one or more allowlisted sections', async () => {
    const harness = createHarness();
    await expect(
      harness.service.requestExport({
        actorUserId: 'requester-1',
        sessionId: 'session-requester',
        requestId: 'http-request-1',
        reason: 'too short',
        scope: ['audit'],
        now,
      }),
    ).rejects.toMatchObject({ code: observabilityErrorCodes.invalidReason });
    await expect(
      harness.service.requestExport({
        actorUserId: 'requester-1',
        sessionId: 'session-requester',
        requestId: 'http-request-2',
        reason: 'Investigate a production outage',
        scope: ['audit', 'audit'],
        now,
      }),
    ).rejects.toMatchObject({ code: observabilityErrorCodes.invalidScope });
    expect(harness.stepUpPolicy.assertConfirmed).not.toHaveBeenCalled();
    expect(harness.store.create).not.toHaveBeenCalled();
  });

  it('rejects missing, malformed, future, and over-limit audit selections before step-up', async () => {
    const harness = createHarness(null);
    const invalidSelections = [
      undefined,
      {
        fromDate: '2026-09-28',
        throughDate: '2026-10-29',
        organizationalUnitId: null,
      },
      {
        fromDate: '2026-02-29',
        throughDate: '2026-03-01',
        organizationalUnitId: null,
      },
      {
        fromDate: '2026-10-29',
        throughDate: '2026-10-30',
        organizationalUnitId: null,
      },
      {
        fromDate: '2026-10-01',
        throughDate: '2026-10-29',
        organizationalUnitId: 'invalid/ou',
      },
    ];

    for (const [index, auditSelection] of invalidSelections.entries()) {
      await expect(
        harness.service.requestExport({
          actorUserId: 'requester-1',
          sessionId: 'session-requester',
          requestId: `invalid-selection-${index}`,
          reason: 'Investigate a production outage',
          scope: ['audit'],
          auditSelection,
          now,
        }),
      ).rejects.toMatchObject({ code: observabilityErrorCodes.invalidAuditSelection });
    }
    expect(harness.stepUpPolicy.assertConfirmed).not.toHaveBeenCalled();
    expect(harness.store.create).not.toHaveBeenCalled();
  });

  it('records an auditable request before making it approvable and binds the first step-up purpose', async () => {
    const harness = createHarness(null);
    const result = await harness.service.requestExport({
      actorUserId: 'requester-1',
      sessionId: 'session-requester',
      requestId: 'http-request-3',
      code: '123456',
      reason: '  Investigate   production outage  ',
      scope: ['recent-logs', 'audit'],
      auditSelection,
      now,
    });

    expect(harness.stepUpPolicy.assertConfirmed).toHaveBeenCalledWith({
      caller: { subjectId: 'requester-1', sessionId: 'session-requester' },
      purpose: stepUpPurposes.supportBundleRequest,
      code: '123456',
      requireLocalSuperAdmin: true,
    });
    expect(harness.configurationLoader.load).toHaveBeenCalledTimes(1);
    expect(harness.store.create).toHaveBeenCalledWith(
      expect.objectContaining({
        status: 'PENDING_AUDIT',
        requestedByUserId: 'requester-1',
        reason: 'Investigate production outage',
        scope: ['audit', 'recent-logs'],
        auditSelection,
        expiresAtMs: now.getTime() + supportBundleExportPolicy.requestValidityMs,
      }),
    );
    expect(recordAuditEntry).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({
        action: 'support_bundle.export_requested',
        requestId: 'http-request-3',
        metadata: expect.objectContaining({
          reason: 'Investigate production outage',
          scope: ['audit', 'recent-logs'],
          auditSelection,
        }),
      }),
    );
    expect(harness.events).toEqual(['create', 'audit', 'transition:PENDING_APPROVAL']);
    expect(result.status).toBe('PENDING_APPROVAL');
  });

  it('does not make a request approvable if its audit write fails', async () => {
    const harness = createHarness(null);
    jest.mocked(recordAuditEntry).mockImplementationOnce(async (client, input) => {
      harness.events.push('audit');
      await getAuditWriterDouble('supportBundleExport')!.run(client, input as never);
      throw new Error('audit offline');
    });

    await expect(
      harness.service.requestExport({
        actorUserId: 'requester-1',
        sessionId: 'session-requester',
        requestId: 'http-request-4',
        reason: 'Investigate a production outage',
        scope: ['audit'],
        auditSelection,
        now,
      }),
    ).rejects.toThrow('audit offline');
    expect(harness.events).toEqual(['create', 'audit', 'transition:FAILED']);
    expect(harness.store.transition).toHaveBeenCalledWith(
      expect.objectContaining({
        expectedStatus: 'PENDING_AUDIT',
        nextStatus: 'FAILED',
        releaseActorLock: true,
      }),
    );
  });

  it('requires an independent, freshly confirmed approver and the exact requested scope', async () => {
    const pending = record({ status: 'PENDING_APPROVAL' });
    const harness = createHarness(pending);
    await expect(
      harness.service.approveExport({
        requestId,
        actorUserId: 'requester-1',
        sessionId: 'requester-session',
        requestContextId: 'http-request-5',
        scope: pending.scope,
        now,
      }),
    ).rejects.toMatchObject({ code: observabilityErrorCodes.approverMustDiffer });
    await expect(
      harness.service.approveExport({
        requestId,
        actorUserId: 'approver-2',
        sessionId: 'approver-session',
        requestContextId: 'http-request-6',
        scope: ['audit'],
        now,
      }),
    ).rejects.toMatchObject({ code: observabilityErrorCodes.scopeMismatch });
    await expect(
      harness.service.approveExport({
        requestId,
        actorUserId: 'approver-2',
        sessionId: 'approver-session',
        requestContextId: 'http-request-6b',
        scope: pending.scope,
        auditSelection: {
          fromDate: '2026-10-02',
          throughDate: '2026-10-29',
          organizationalUnitId: null,
        },
        now,
      }),
    ).rejects.toMatchObject({ code: observabilityErrorCodes.scopeMismatch });
    await expect(
      harness.service.approveExport({
        requestId,
        actorUserId: 'approver-2',
        sessionId: 'approver-session',
        requestContextId: 'http-request-6c',
        scope: pending.scope,
        auditSelection: {
          ...auditSelection,
          organizationalUnitId: 'different-ou',
        },
        now,
      }),
    ).rejects.toMatchObject({ code: observabilityErrorCodes.scopeMismatch });
    expect(harness.stepUpPolicy.assertConfirmed).not.toHaveBeenCalled();

    const result = await harness.service.approveExport({
      requestId,
      actorUserId: 'approver-2',
      sessionId: 'approver-session',
      requestContextId: 'http-request-7',
      code: '654321',
      scope: ['configuration', 'audit'],
      auditSelection,
      now,
    });
    expect(harness.stepUpPolicy.assertConfirmed).toHaveBeenCalledWith({
      caller: { subjectId: 'approver-2', sessionId: 'approver-session' },
      purpose: stepUpPurposes.supportBundleApproval,
      code: '654321',
      requireLocalSuperAdmin: true,
    });
    expect(harness.store.transition).toHaveBeenNthCalledWith(
      1,
      expect.objectContaining({
        expectedStatus: 'PENDING_APPROVAL',
        nextStatus: 'APPROVAL_AUDIT_PENDING',
        actorUserId: 'approver-2',
        requireDifferentApprover: true,
        expectedScope: ['audit', 'configuration'],
        expectedAuditSelection: auditSelection,
        nextOpenExpiryMs: now.getTime() + supportBundleExportPolicy.approvalValidityMs,
      }),
    );
    expect(harness.store.transition).toHaveBeenNthCalledWith(
      2,
      expect.objectContaining({
        expectedStatus: 'APPROVAL_AUDIT_PENDING',
        nextStatus: 'APPROVED',
      }),
    );
    expect(harness.events.slice(-3)).toEqual([
      'transition:APPROVAL_AUDIT_PENDING',
      'audit',
      'transition:APPROVED',
    ]);
    expect(result).toMatchObject({
      status: 'APPROVED',
      requestedByUserId: 'requester-1',
      approvedByUserId: 'approver-2',
      scope: ['audit', 'configuration'],
      approvalExpiresAt: new Date(
        now.getTime() + supportBundleExportPolicy.approvalValidityMs,
      ).toISOString(),
    });
  });

  it('consumes the exact approved request before generation and allows only the requester to download once', async () => {
    const approved = record({
      status: 'APPROVED',
      approvedByUserId: 'approver-2',
      approvedAt: now.toISOString(),
      approvedAtMs: now.getTime(),
      approvalExpiresAtMs: now.getTime() + supportBundleExportPolicy.approvalValidityMs,
    });
    const harness = createHarness(approved);
    const archive: SupportBundleArchive = {
      fileName: 'approved.zip',
      contentType: 'application/zip',
      stream: Readable.from([]),
      cleanup: jest.fn().mockResolvedValue(undefined),
    };
    const createArchive = jest.spyOn(harness.service, 'createArchive').mockResolvedValue(archive);

    await expect(
      harness.service.downloadApprovedExport({
        requestId,
        actorUserId: 'someone-else',
        sessionId: 'other-session',
        requestContextId: 'http-request-8',
        now,
      }),
    ).rejects.toMatchObject({ code: observabilityErrorCodes.requestNotOwned });
    expect(createArchive).not.toHaveBeenCalled();

    const result = await harness.service.downloadApprovedExport({
      requestId,
      actorUserId: 'requester-1',
      sessionId: 'requester-session',
      requestContextId: 'http-request-9',
      code: '999999',
      now,
    });

    expect(result).not.toBe(archive);
    expect(result.stream).toBe(archive.stream);
    expect(result.recordDeliveryStarted).toEqual(expect.any(Function));
    expect(result.recordDeliveryOutcome).toEqual(expect.any(Function));
    expect(harness.stepUpPolicy.assertConfirmed).toHaveBeenCalledWith({
      caller: { subjectId: 'requester-1', sessionId: 'requester-session' },
      purpose: stepUpPurposes.supportBundleDownload,
      code: '999999',
      requireLocalSuperAdmin: true,
    });
    expect(harness.store.transition).toHaveBeenNthCalledWith(
      1,
      expect.objectContaining({
        expectedStatus: 'APPROVED',
        nextStatus: 'GENERATING',
        actorUserId: 'requester-1',
        expectedScope: approved.scope,
        expectedAuditSelection: auditSelection,
        releaseActorLock: true,
      }),
    );
    expect(createArchive).toHaveBeenCalledWith(
      expect.objectContaining({
        actorUserId: 'requester-1',
        requestId: 'http-request-9',
        exportRequestId: requestId,
        scope: approved.scope,
        auditSelection,
      }),
    );
    expect(harness.store.transition).toHaveBeenNthCalledWith(
      2,
      expect.objectContaining({
        expectedStatus: 'GENERATING',
        nextStatus: 'COMPLETED',
      }),
    );
    expect(harness.events).toEqual([
      'transition:GENERATING',
      'audit',
      'transition:COMPLETED',
    ]);
    expect(recordAuditEntry).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({
        action: auditLogActions.supportBundleExportStarted,
        entityId: requestId,
        metadata: { scope: approved.scope },
      }),
    );

    await result.recordDeliveryStarted();
    expect(recordAuditEntry).toHaveBeenLastCalledWith(
      expect.anything(),
      expect.objectContaining({
        action: auditLogActions.supportBundleExportDownloadStarted,
        entityId: requestId,
        metadata: { scope: approved.scope },
      }),
    );
    await result.recordDeliveryOutcome({
      outcome: 'downloaded',
      bytes: 128,
      durationMs: 17,
    });
    expect(recordAuditEntry).toHaveBeenLastCalledWith(
      expect.anything(),
      expect.objectContaining({
        action: auditLogActions.supportBundleExportDownloaded,
        entityId: requestId,
        metadata: { bytes: 128, durationMs: 17, scope: approved.scope },
      }),
    );
    expect(harness.events).toEqual([
      'transition:GENERATING',
      'audit',
      'transition:COMPLETED',
      'audit',
      'audit',
    ]);
  });

  it('records a failed request-state finalization without confusing it with archive creation', async () => {
    const approved = record({
      status: 'APPROVED',
      approvedByUserId: 'approver-2',
      approvalExpiresAtMs: now.getTime() + supportBundleExportPolicy.approvalValidityMs,
    });
    const harness = createHarness(approved);
    const archive: SupportBundleArchive = {
      fileName: 'state-transition-failure.zip',
      contentType: 'application/zip',
      stream: Readable.from([]),
      cleanup: jest.fn().mockResolvedValue(undefined),
    };
    jest.spyOn(harness.service, 'createArchive').mockResolvedValue(archive);
    const transitionImplementation = harness.store.transition.getMockImplementation();
    expect(transitionImplementation).toEqual(expect.any(Function));
    harness.store.transition
      .mockImplementationOnce(transitionImplementation!)
      .mockRejectedValueOnce(new Error('request state unavailable'));

    await expect(
      harness.service.downloadApprovedExport({
        requestId,
        actorUserId: 'requester-1',
        sessionId: 'requester-session',
        requestContextId: 'http-request-state-failed',
        now,
      }),
    ).rejects.toThrow('request state unavailable');

    expect(harness.state()?.status).toBe('FAILED');
    expect(getAuditWriterDouble('supportBundleExport')?.rows.map(({ action }) => action)).toEqual([
      auditLogActions.supportBundleExportStarted,
      auditLogActions.supportBundleExportFailed,
    ]);
    expect(getAuditWriterDouble('supportBundleExport')?.rows[1]?.metadata).toEqual({
      reason: 'state_transition_failed',
      scope: approved.scope,
    });
    expect(archive.cleanup).toHaveBeenCalledTimes(1);
  });

  it('records failed and interrupted HTTP delivery as distinct terminal audit actions', async () => {
    const approved = record({
      status: 'APPROVED',
      approvedByUserId: 'approver-2',
      approvalExpiresAtMs: now.getTime() + supportBundleExportPolicy.approvalValidityMs,
    });
    const failedHarness = createHarness(approved);
    jest.spyOn(failedHarness.service, 'createArchive').mockResolvedValue({
      fileName: 'failed-download.zip',
      contentType: 'application/zip',
      stream: Readable.from([]),
      cleanup: jest.fn().mockResolvedValue(undefined),
    });
    const failed = await failedHarness.service.downloadApprovedExport({
      requestId,
      actorUserId: 'requester-1',
      sessionId: 'requester-session',
      requestContextId: 'http-request-download-failed',
      now,
    });
    await failed.recordDeliveryStarted();
    await failed.recordDeliveryOutcome({
      outcome: 'failed',
      reason: 'download_stream_failed',
      bytes: 19,
    });
    expect(getAuditWriterDouble('supportBundleExport')?.rows.at(-1)).toMatchObject({
      action: auditLogActions.supportBundleExportDownloadFailed,
      entityId: requestId,
      metadata: {
        bytes: 19,
        reason: 'download_stream_failed',
        scope: approved.scope,
      },
    });

    getAuditWriterDouble('supportBundleExport')?.reset();
    const interruptedHarness = createHarness(approved);
    jest.spyOn(interruptedHarness.service, 'createArchive').mockResolvedValue({
      fileName: 'interrupted-download.zip',
      contentType: 'application/zip',
      stream: Readable.from([]),
      cleanup: jest.fn().mockResolvedValue(undefined),
    });
    const interrupted = await interruptedHarness.service.downloadApprovedExport({
      requestId,
      actorUserId: 'requester-1',
      sessionId: 'requester-session',
      requestContextId: 'http-request-download-interrupted',
      now,
    });
    await interrupted.recordDeliveryStarted();
    await interrupted.recordDeliveryOutcome({ outcome: 'interrupted', bytes: 7 });
    expect(getAuditWriterDouble('supportBundleExport')?.rows.map(({ action }) => action)).toEqual([
      auditLogActions.supportBundleExportStarted,
      auditLogActions.supportBundleExportDownloadStarted,
      auditLogActions.supportBundleExportDownloadInterrupted,
    ]);
    expect(getAuditWriterDouble('supportBundleExport')?.rows.at(-1)?.metadata).toEqual({
      bytes: 7,
      reason: 'client_aborted',
      scope: approved.scope,
    });
  });

  it('records a failed generation without copying raw exception text into audit metadata', async () => {
    const approved = record({
      status: 'APPROVED',
      approvedByUserId: 'approver-2',
      approvalExpiresAtMs: now.getTime() + supportBundleExportPolicy.approvalValidityMs,
    });
    const harness = createHarness(approved);
    jest
      .spyOn(harness.service, 'createArchive')
      .mockRejectedValue(new Error('database password=unsafe-value'));

    await expect(
      harness.service.downloadApprovedExport({
        requestId,
        actorUserId: 'requester-1',
        sessionId: 'requester-session',
        requestContextId: 'http-request-failed',
        now,
      }),
    ).rejects.toThrow('database password=unsafe-value');

    expect(harness.state()?.status).toBe('FAILED');
    expect(getAuditWriterDouble('supportBundleExport')?.rows.map(({ action }) => action)).toEqual([
      auditLogActions.supportBundleExportStarted,
      auditLogActions.supportBundleExportFailed,
    ]);
    expect(getAuditWriterDouble('supportBundleExport')?.rows[1]?.metadata).toEqual({
      reason: 'generation_failed',
      scope: approved.scope,
    });
  });

  it('records an interrupted generation and releases the request as interrupted', async () => {
    const approved = record({
      status: 'APPROVED',
      approvedByUserId: 'approver-2',
      approvalExpiresAtMs: now.getTime() + supportBundleExportPolicy.approvalValidityMs,
    });
    const harness = createHarness(approved);
    let markArchiveStarted!: () => void;
    const archiveStarted = new Promise<void>((resolve) => {
      markArchiveStarted = resolve;
    });
    jest.spyOn(harness.service, 'createArchive').mockImplementation(
      ({ signal }) =>
        new Promise((_resolve, reject) => {
          signal?.addEventListener('abort', () => reject(signal.reason), { once: true });
          markArchiveStarted();
        }),
    );
    const abortController = new AbortController();
    const pending = harness.service.downloadApprovedExport({
      requestId,
      actorUserId: 'requester-1',
      sessionId: 'requester-session',
      requestContextId: 'http-request-interrupted',
      signal: abortController.signal,
      now,
    });
    await archiveStarted;
    abortController.abort(new Error('client disconnected'));

    await expect(pending).rejects.toThrow('client disconnected');
    expect(harness.state()?.status).toBe('INTERRUPTED');
    expect(getAuditWriterDouble('supportBundleExport')?.rows.map(({ action }) => action)).toEqual([
      auditLogActions.supportBundleExportStarted,
      auditLogActions.supportBundleExportInterrupted,
    ]);
    expect(getAuditWriterDouble('supportBundleExport')?.rows[1]?.metadata).toEqual({
      reason: 'client_aborted',
      scope: approved.scope,
    });
  });

  it('refuses an expired approval before requesting a new proof or generating data', async () => {
    const expired = record({
      status: 'APPROVED',
      approvedByUserId: 'approver-2',
      approvalExpiresAtMs: now.getTime(),
    });
    const harness = createHarness(expired);
    const createArchive = jest.spyOn(harness.service, 'createArchive');

    await expect(
      harness.service.downloadApprovedExport({
        requestId,
        actorUserId: 'requester-1',
        sessionId: 'requester-session',
        requestContextId: 'http-request-10',
        now,
      }),
    ).rejects.toMatchObject({ code: observabilityErrorCodes.requestExpired });
    expect(harness.stepUpPolicy.assertConfirmed).not.toHaveBeenCalled();
    expect(createArchive).not.toHaveBeenCalled();
  });

  it('rechecks that the requested sections are still enabled at approval time', async () => {
    const pending = record({ status: 'PENDING_APPROVAL' });
    const harness = createHarness(pending);
    harness.configurationLoader.load.mockResolvedValue(
      configuration({ includeAuditExport: false }),
    );

    await expect(
      harness.service.approveExport({
        requestId,
        actorUserId: 'approver-2',
        sessionId: 'approver-session',
        requestContextId: 'http-request-11',
        scope: pending.scope,
        auditSelection,
        now,
      }),
    ).rejects.toMatchObject({ code: observabilityErrorCodes.scopeUnavailable });
    expect(harness.stepUpPolicy.assertConfirmed).toHaveBeenCalledTimes(1);
    expect(harness.store.transition).not.toHaveBeenCalled();
  });
});
