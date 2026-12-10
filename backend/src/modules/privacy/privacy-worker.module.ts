import { Module } from '@nestjs/common';
import { BullModule } from '@nestjs/bullmq';
import { SettingsModule } from '../settings/settings.module';
import { PrincipalContextInvalidator } from '../../common/principal-context/principal-context-invalidator.service';
import { privacyQueueName } from './privacy.constants';
import { PrivacyProcessor } from './privacy.processor';
import { privacyCoreProviders } from './privacy.providers';
import { PrivacySchedulerService } from './privacy.scheduler.service';
import { PrivacyDeletionReconciler } from './deletion/privacy-deletion-reconciler.service';
import { MAIL_TRANSPORT } from '../notifications/email/mail-transport';
import { SmtpMailTransport } from '../notifications/email/smtp-mail-transport';
import { PrivacyMailer } from './notices/privacy-mailer.service';
import { OutboxModule } from '../../common/outbox/outbox.module';
import { PrivacyOutboxDispatcher } from './outbox/privacy-outbox.dispatcher';

/** Paket 2.6: privacy jobs in the worker (no controllers). */
@Module({
  imports: [SettingsModule, BullModule.registerQueue({ name: privacyQueueName }), OutboxModule],
  providers: [
    PrincipalContextInvalidator,
    ...privacyCoreProviders,
    PrivacyProcessor,
    PrivacySchedulerService,
    PrivacyDeletionReconciler,
    PrivacyMailer,
    // W3.52: the worker drains the same outbox, so a request whose API process
    // died between COMMIT and nudge is still delivered.
    PrivacyOutboxDispatcher,
    SmtpMailTransport,
    { provide: MAIL_TRANSPORT, useExisting: SmtpMailTransport },
  ],
})
export class PrivacyWorkerModule {}
