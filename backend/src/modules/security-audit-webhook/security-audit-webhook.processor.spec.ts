import { Logger } from '@nestjs/common';
import { SecurityAuditWebhookProcessor } from './security-audit-webhook.processor';
import type { SecurityAuditWebhookDelivery } from './security-audit-webhook.delivery';
import { SecurityAuditWebhookTickError } from './security-audit-webhook.tick-error';

/*
  W3.44 (`BA-security-audit-webhook-06`): the acceptance criterion for the
  processor is "job failed, retry, visible alarm, no worker crash" - so the only
  thing worth testing here is that the error leaves `process()` instead of being
  swallowed, and that it does so with a code in the log.
*/

describe('audit webhook processor (W3.44)', () => {
  const build = (runTick: () => Promise<unknown>) =>
    new SecurityAuditWebhookProcessor({ runTick } as unknown as SecurityAuditWebhookDelivery);

  it('re-throws a failed tick, so BullMQ marks the job failed', async () => {
    const error = new SecurityAuditWebhookTickError('TICK_STATE_DB_ERROR', new Error('db down'));
    const warn = jest.spyOn(Logger.prototype, 'error').mockImplementation(() => undefined);
    try {
      await expect(build(async () => Promise.reject(error)).process()).rejects.toBe(error);
      expect(warn.mock.calls.map((call) => String(call[0])).join('\n')).toContain(
        'security_audit_webhook_tick_error=TICK_STATE_DB_ERROR',
      );
    } finally {
      warn.mockRestore();
    }
  });

  it('resolves a healthy tick, so a sent batch is never retried', async () => {
    await expect(
      build(async () => ({ status: 'sent', events: 3 })).process(),
    ).resolves.toBeUndefined();
  });
});
