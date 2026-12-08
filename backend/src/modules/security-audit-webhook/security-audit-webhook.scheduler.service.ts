import { Injectable, Logger, OnModuleInit } from '@nestjs/common';
import { InjectQueue } from '@nestjs/bullmq';
import { Queue } from 'bullmq';
import { registerRepeatableJob } from '../../common/scheduled-jobs/register-repeatable-job';
import {
  securityAuditWebhookIntervalMs,
  securityAuditWebhookJobName,
  securityAuditWebhookQueueName,
  securityAuditWebhookSchedulerId,
} from './security-audit-webhook.constants';

/** Idempotent by scheduler id, so restarts and extra workers converge on one schedule. */
@Injectable()
export class SecurityAuditWebhookSchedulerService implements OnModuleInit {
  private readonly logger = new Logger('SecurityAuditWebhookScheduler');

  constructor(@InjectQueue(securityAuditWebhookQueueName) private readonly queue: Queue) {}

  async onModuleInit(): Promise<void> {
    await registerRepeatableJob({
      queue: this.queue,
      schedulerId: securityAuditWebhookSchedulerId,
      jobName: securityAuditWebhookJobName,
      label: 'security_audit_webhook',
      schedule: { kind: 'every', milliseconds: securityAuditWebhookIntervalMs },
      // W3.44 (`BA-security-audit-webhook-06`): a tick that throws is retried
      // twice before it lands in the failed set. The cursor and the lease make a
      // retry safe - a tick that already committed is not repeated - so the only
      // job of this schedule is to bridge a short database hiccup without
      // waiting for the next minute.
      attempts: 3,
      backoffMilliseconds: 5_000,
      completedJobsToKeep: 5,
      failedJobsToKeep: 20,
      logger: this.logger,
    });
  }
}
