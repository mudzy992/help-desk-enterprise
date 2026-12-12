import { Logger } from '@nestjs/common';
import { ConfigVersionAuditService } from './config-version-audit.service';

/*
  W3.92 (`BA-config-versioning-19`): what the read/refusal history promises.

  The double below is a fake **transaction client**, not a mocked writer: the real
  `appendAuditLog` runs over it, so the action registry, the metadata allowlist, the
  scope rule and the hash chain all execute here. A field the registry does not allow
  fails this spec with the same error production would raise.
*/
function clientDouble() {
  const rows: Record<string, unknown>[] = [];
  const client = {
    rows,
    $executeRaw: jest.fn(async () => 1),
    auditLog: {
      findFirst: jest.fn(async () => null),
      create: jest.fn(async ({ data }: { data: Record<string, unknown> }) => {
        rows.push(data);
        return data;
      }),
    },
  };
  return client;
}

describe('config version read and refusal audit (W3.92)', () => {
  it('records a content read with the operation, not the content', async () => {
    const client = clientDouble();
    const service = new ConfigVersionAuditService(client as never);

    await service.recordContentRead({
      actorUserId: 'user-7',
      entityType: 'config_version',
      entityId: 'version-3',
      metadata: { operation: 'diff', againstVersion: 'version-2' },
    });

    expect(client.rows).toHaveLength(1);
    expect(client.rows[0]).toMatchObject({
      action: 'config_version.content_read',
      entityType: 'config_version',
      entityId: 'version-3',
      actorUserId: 'user-7',
      metadata: { operation: 'diff', againstVersion: 'version-2' },
    });
  });

  it('names a package read as a package event', async () => {
    const client = clientDouble();
    const service = new ConfigVersionAuditService(client as never);

    await service.recordContentRead({
      actorUserId: 'user-7',
      entityType: 'config_package',
      entityId: 'sha256:abc',
      metadata: { operation: 'import_preview', canImport: false, blockers: 2 },
    });

    expect(client.rows[0]).toMatchObject({
      entityType: 'config_package',
      entityId: 'sha256:abc',
      metadata: { operation: 'import_preview', canImport: false, blockers: 2 },
    });
  });

  it('cannot smuggle snapshot content through the read entry', async () => {
    const client = clientDouble();
    const service = new ConfigVersionAuditService(client as never);

    await expect(
      service.recordContentRead({
        actorUserId: 'user-7',
        entityType: 'config_version',
        entityId: 'version-3',
        // The allowlist for `content_read` has no `snapshot` key, on purpose.
        metadata: { operation: 'diff', snapshot: { settings: { sla: '4h' } } } as never,
      }),
    ).rejects.toThrow(/AUDIT_METADATA_FIELD_NOT_ALLOWED/u);
    expect(client.rows).toHaveLength(0);
  });

  it('keeps the caller\'s refusal when the audit write fails, and says so', async () => {
    const client = clientDouble();
    client.auditLog.create.mockRejectedValueOnce(new Error('audit unavailable'));
    const warn = jest.spyOn(Logger.prototype, 'warn').mockImplementation(() => undefined);
    const service = new ConfigVersionAuditService(client as never);

    await expect(
      service.recordRefusal({
        actorUserId: 'user-7',
        entityType: 'config_version',
        entityId: 'version-3',
        metadata: { operation: 'activate', reason: 'CONFIG_NOT_READY' },
      }),
    ).resolves.toBeUndefined();

    // A refused mutation stays a refusal; it does not become a 500 because the audit
    // table was unavailable. The gap is logged instead of swallowed silently.
    expect(client.rows).toHaveLength(0);
    expect(warn).toHaveBeenCalled();
    warn.mockRestore();
  });

  it('records the refusal with the code the caller was given', async () => {
    const client = clientDouble();
    const service = new ConfigVersionAuditService(client as never);

    await service.recordRefusal({
      actorUserId: null,
      entityType: 'config_version',
      entityId: 'version-3',
      metadata: { operation: 'rollback', reason: 'CONFIG_ROLLBACK_DISABLED' },
    });

    expect(client.rows[0]).toMatchObject({
      action: 'config_version.attempt_refused',
      entityId: 'version-3',
      actorUserId: null,
      metadata: { operation: 'rollback', reason: 'CONFIG_ROLLBACK_DISABLED' },
    });
  });
});
