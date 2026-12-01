import { Module } from '@nestjs/common';
import { CacheInvalidationModule } from '../../common/cache-invalidation/cache-invalidation.module';
import { AuthenticationModule } from '../authentication/authentication.module';
import { AuthorizationModule } from '../authorization/authorization.module';
import { OrganizationalUnitPrincipalInvalidationDispatcher } from './organizational-unit-principal-invalidation.dispatcher';
import { OrganizationalUnitsController } from './organizational-units.controller';
import { OrganizationalUnitsService } from './organizational-units.service';

@Module({
  imports: [
    AuthenticationModule,
    AuthorizationModule,
    /*
      W2.60 (`BA-organizational-units-05`): owns the outbox-backed invalidation the
      dispatcher below delivers through. It is `@Global()`, but the import states
      the dependency instead of relying on where else the module is mounted.
    */
    CacheInvalidationModule,
  ],
  controllers: [OrganizationalUnitsController],
  providers: [
    OrganizationalUnitsService,
    /*
      W2.60: the mandatory delivery path for unit-write invalidation. Not optional
      — a module without it would commit unit writes whose cache/socket notice
      nobody owns.
    */
    OrganizationalUnitPrincipalInvalidationDispatcher,
  ],
})
export class OrganizationalUnitsModule {}
