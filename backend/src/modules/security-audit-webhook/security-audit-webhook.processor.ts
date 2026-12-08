import { Logger } from '@nestjs/common';
import { Processor, WorkerHost } from '@nestjs/bullmq';
import { securityAuditWebhookQueueName } from './security-audit-webhook.constants';
import { SecurityAuditWebhookDelivery } from './security-audit-webhook.delivery';
import { classifySecurityAuditWebhookTickError } from './security-audit-webhook.tick-error';

/**
 * Paket 5.4.2 (stavka 3): the export tick runs in the worker, never in an API request.
 *
 * W3.44 (`BA-security-audit-webhook-06`): the catch here used to log and resolve,
 * which kept the worker up and everything else quiet - BullMQ never saw a failed
 * job, so `attempts`, backoff and the failed set were bypassed and an outage of
 * the settings or the state database lasted until somebody read the logs. The
 * error is still logged (with a stable code) and still does not crash the
 * worker, but it is **re-thrown**: a rejected job is what makes the retry, the
 * failed retention and the operator's DLQ view true.
 */
@Processor(securityAuditWebhookQueueName)
export class SecurityAuditWebhookProcessor extends WorkerHost {
  private readonly logger = new Logger('SecurityAuditWebhookProcessor');

  constructor(private readonly delivery: SecurityAuditWebhookDelivery) {
    super();
  }

  async process(): Promise<void> {
    try {
      await this.delivery.runTick(new Date());
    } catch (error) {
      const code = classifySecurityAuditWebhookTickError(error);
      this.logger.error(`security_audit_webhook_tick_error=${code}`);
      throw error;
    }
  }
}
