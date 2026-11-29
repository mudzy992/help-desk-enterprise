import { Module } from '@nestjs/common';
import { CacheInvalidationModule } from '../../common/cache-invalidation/cache-invalidation.module';
import { AuthenticationModule } from '../authentication/authentication.module';
import { AuthorizationModule } from '../authorization/authorization.module';
import { SettingsModule } from '../settings/settings.module';
import { TicketAssignmentConfigurationLoader } from '../tickets/assignment/ticket-assignment-configuration.loader';
import { GroupMembershipInvalidationDispatcher } from './group-membership-invalidation.dispatcher';
import { GroupsController } from './groups.controller';
import { GroupsMineController } from './groups-mine.controller';
import { GroupsService } from './groups.service';

@Module({
  imports: [
    AuthenticationModule,
    AuthorizationModule,
    SettingsModule,
    /*
      W2.43 (`BA-groups-08`): owns the outbox-backed cache invalidation the
      dispatcher below delivers through. It is `@Global()`, but the import states the
      dependency instead of relying on where else the module happens to be mounted.
    */
    CacheInvalidationModule,
  ],
  // GroupsMineController's fixed path `groups/mine` must be registered ahead
  // of GroupsController, whose `GET :groupId` would otherwise shadow it.
  controllers: [GroupsMineController, GroupsController],
  providers: [
    GroupsService,
    TicketAssignmentConfigurationLoader,
    /*
      W2.43 (`BA-groups-08`): the mandatory delivery path for membership
      invalidation. Not optional — a GroupsModule without it would commit group
      writes whose cache/socket notice nobody owns.
    */
    GroupMembershipInvalidationDispatcher,
  ],
  exports: [GroupsService],
})
export class GroupsModule {}
