import { previewPrivilegedAuditReplay } from './replay-privileged-audit';
import { privilegedAuditTopic } from '../common/privileged-audit/privileged-audit.outbox';

describe('replay-privileged-audit selection', () => {
  it('previews only the four reviewed audit metadata dead-letter errors, oldest first, without payload', async () => {
    const selected = [
      { id: 'row-1', lastError: 'Error: AUDIT_METADATA_FIELD_NOT_ALLOWED:auth.session_revoked:reason' },
    ];
    const count = jest.fn(async (_args: Record<string, unknown>) => 1345);
    const findMany = jest.fn(async (_args: Record<string, unknown>) => selected);
    const client = { outboxMessage: { count, findMany } } as never;

    await expect(previewPrivilegedAuditReplay(client, 50)).resolves.toEqual({
      eligible: 1345,
      selected,
    });
    expect(count).toHaveBeenCalledWith({
      where: {
        topic: privilegedAuditTopic,
        status: 'DEAD_LETTER',
        lastError: {
          in: [
            'Error: AUDIT_METADATA_FIELD_NOT_ALLOWED:auth.sessions_revoked_all:count',
            'Error: AUDIT_METADATA_FIELD_NOT_ALLOWED:auth.mfa_recovery_used:remaining',
            'Error: AUDIT_METADATA_FIELD_NOT_ALLOWED:auth.session_revoked:reason',
            'Error: AUDIT_METADATA_FIELD_NOT_ALLOWED:auth.mfa_passkey_enrolled:aaguid',
          ],
        },
      },
    });
    expect(findMany).toHaveBeenCalledWith({
      where: {
        topic: privilegedAuditTopic,
        status: 'DEAD_LETTER',
        lastError: {
          in: [
            'Error: AUDIT_METADATA_FIELD_NOT_ALLOWED:auth.sessions_revoked_all:count',
            'Error: AUDIT_METADATA_FIELD_NOT_ALLOWED:auth.mfa_recovery_used:remaining',
            'Error: AUDIT_METADATA_FIELD_NOT_ALLOWED:auth.session_revoked:reason',
            'Error: AUDIT_METADATA_FIELD_NOT_ALLOWED:auth.mfa_passkey_enrolled:aaguid',
          ],
        },
      },
      orderBy: [{ createdAt: 'asc' }, { id: 'asc' }],
      take: 50,
      select: { id: true, lastError: true },
    });
  });
});
