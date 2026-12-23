import { Module } from '@nestjs/common';
import { IntegrationQueueCoreModule } from '../integration-queue/integration-queue-core.module';
import { WebsocketAdapterHealthModule } from '../websocket/websocket-adapter-health.module';
import { HealthController } from './health.controller';
import { ApiLifecycleService } from './api-lifecycle.service';

@Module({
  imports: [WebsocketAdapterHealthModule, IntegrationQueueCoreModule],
  controllers: [HealthController],
  providers: [ApiLifecycleService],
  exports: [ApiLifecycleService],
})
export class HealthModule {}
