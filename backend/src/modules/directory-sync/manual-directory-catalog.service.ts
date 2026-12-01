import { Injectable, Optional } from '@nestjs/common';
import type { CacheInvalidationService } from '../../common/cache-invalidation/cache-invalidation.service';
import { PrincipalContextInvalidator } from '../../common/principal-context/principal-context-invalidator.service';
import { PrismaService } from '../../common/prisma/prisma.service';
import type { OrganizationalUnitDeleteResponse } from '../organizational-units/organizational-unit-delete.types';
import { OrganizationalUnitError } from '../organizational-units/organizational-unit.error';
import { mapOrganizationalUnitError } from '../organizational-units/map-organizational-unit-error';
import {
  createOrganizationalUnitFromTree,
  type CreateOrganizationalUnitFromTreeInput,
  type CreateOrganizationalUnitFromTreeResponse,
} from './create-organizational-unit-from-tree';
import { createManualDirectoryOrganizationalUnit } from './create-manual-directory-organizational-unit';
import { deleteManualDirectoryOrganizationalUnit } from './delete-manual-directory-organizational-unit';
import { DirectoryReadCache } from './directory-read.cache';
import { listManualDirectoryOrganizationalUnits } from './list-manual-directory-organizational-units';
import { mapManualDirectoryCatalogError } from './map-manual-directory-catalog-error';
import type {
  CreateManualDirectoryOrganizationalUnitInput,
  ManualDirectoryCatalogAuditContext,
  ManualDirectoryOrganizationalUnitResponse,
  UpdateManualDirectoryOrganizationalUnitInput,
} from './manual-directory-catalog.types';
import { updateManualDirectoryOrganizationalUnit } from './update-manual-directory-organizational-unit';

const emptyAuditContext: ManualDirectoryCatalogAuditContext = {
  actorUserId: null,
  requestId: null,
};

@Injectable()
export class ManualDirectoryCatalogService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly directoryReadCache: DirectoryReadCache,
    @Optional()
    private readonly principalContextInvalidator?: PrincipalContextInvalidator,
    /**
     * W2.60 (`BA-organizational-units-05`): the durable half of the invalidation a
     * catalogue deletion owes when it also deletes the materialized tree unit.
     */
    @Optional()
    private readonly cacheInvalidation?: CacheInvalidationService,
  ) {}

  listOrganizationalUnits(): Promise<readonly ManualDirectoryOrganizationalUnitResponse[]> {
    return this.execute(() => listManualDirectoryOrganizationalUnits(this.prisma));
  }

  createOrganizationalUnit(
    input: CreateManualDirectoryOrganizationalUnitInput,
    context: ManualDirectoryCatalogAuditContext = emptyAuditContext,
  ): Promise<ManualDirectoryOrganizationalUnitResponse> {
    return this.execute(async () => {
      const created = await createManualDirectoryOrganizationalUnit(this.prisma, input, context);
      this.directoryReadCache.clear();
      return created;
    });
  }

  /**
   * W2.36c: create the catalogue row **and** the tree row in one transaction, so
   * the operator never sees "sačuvano u katalogu" for a unit that will not appear.
   */
  createFromTree(
    input: CreateOrganizationalUnitFromTreeInput,
    context: ManualDirectoryCatalogAuditContext = emptyAuditContext,
  ): Promise<CreateOrganizationalUnitFromTreeResponse> {
    return this.execute(async () => {
      const created = await createOrganizationalUnitFromTree(this.prisma, input, context);
      this.directoryReadCache.clear();
      return created;
    });
  }

  updateOrganizationalUnit(
    externalId: string,
    input: UpdateManualDirectoryOrganizationalUnitInput,
    context: ManualDirectoryCatalogAuditContext = emptyAuditContext,
  ): Promise<ManualDirectoryOrganizationalUnitResponse> {
    return this.execute(async () => {
      const updated = await updateManualDirectoryOrganizationalUnit(
        this.prisma,
        externalId,
        input,
        context,
      );
      this.directoryReadCache.clear();
      return updated;
    });
  }

  async deleteOrganizationalUnit(
    externalId: string,
    context: ManualDirectoryCatalogAuditContext = emptyAuditContext,
  ): Promise<OrganizationalUnitDeleteResponse> {
    const outcome = await this.execute(() =>
      deleteManualDirectoryOrganizationalUnit(
        this.prisma,
        externalId,
        context,
        this.cacheInvalidation,
      ),
    );
    this.directoryReadCache.clear();
    await this.publishPrincipals(outcome.committedPrincipals);
    return { warnings: outcome.warnings };
  }

  /**
   * W2.60: the transaction already committed the `authzVersion` fence and the
   * durable notice, so this only publishes them. `notifyUserChanged` does not
   * bump again (a second bump would widen the very window the commit closed),
   * and a failure here is logged by the invalidator instead of failing a
   * committed deletion.
   */
  private async publishPrincipals(
    committed: readonly { readonly userId: string; readonly authzVersion: number }[],
  ): Promise<void> {
    if (committed.length === 0) {
      return;
    }
    try {
      for (const entry of committed) {
        await this.principalContextInvalidator?.notifyUserChanged(
          entry.userId,
          entry.authzVersion,
        );
      }
    } catch {
      // Best effort; the outbox owns the retry.
    }
  }

  private async execute<T>(operation: () => Promise<T>): Promise<T> {
    try {
      return await operation();
    } catch (error) {
      if (error instanceof OrganizationalUnitError) {
        throw mapOrganizationalUnitError(error);
      }
      mapManualDirectoryCatalogError(error);
    }
  }
}
