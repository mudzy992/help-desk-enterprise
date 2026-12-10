import { Module } from '@nestjs/common';
import { BullModule } from '@nestjs/bullmq';
import { AuthenticationModule } from '../authentication/authentication.module';
import { SecurityModule } from '../security/security.module';
import { AuthorizationModule } from '../authorization/authorization.module';
import { SettingsModule } from '../settings/settings.module';
import { PrivacyIdentityConfirmer } from './privacy-identity-confirmer';
import { PrivacyController } from './privacy.controller';
import { PrivacyNoticeController } from './record/privacy-notice.controller';
import { PrivacyNoticeAdminController } from './record/privacy-notice-admin.controller';
import { privacyCoreProviders } from './privacy.providers';
import { privacyQueueName } from './privacy.constants';
import { AnonymizationRequestService } from './anonymization/anonymization-request.service';
import { RetentionQueueService } from './retention/retention-queue.service';
import { OutboxModule } from '../../common/outbox/outbox.module';
import { PrivacyOutboxDispatcher } from './outbox/privacy-outbox.dispatcher';

/** Paket 2.6: privacy module (API side). */
@Module({
  imports: [
    AuthenticationModule,
    SecurityModule,
    AuthorizationModule,
    SettingsModule,
    // Producer only: the worker owns the processor.
    BullModule.registerQueue({ name: privacyQueueName }),
    OutboxModule,
  ],
  controllers: [PrivacyController, PrivacyNoticeController, PrivacyNoticeAdminController],
  providers: [
    ...privacyCoreProviders,
    PrivacyIdentityConfirmer,
    RetentionQueueService,
    AnonymizationRequestService,
    PrivacyOutboxDispatcher,
  ],
})
export class PrivacyModule {}
