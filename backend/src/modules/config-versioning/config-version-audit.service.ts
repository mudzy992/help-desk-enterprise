import { Injectable, Logger } from '@nestjs/common';
import { PrismaService } from '../../common/prisma/prisma.service';
import { appendAuditLog } from '../audit-log/append-audit-log';
import { auditLogActions, auditLogEntityTypes } from '../audit-log/audit-log.constants';
import type { JsonValue } from '../change-log/change-log.types';

/**
 * W3.92 (`BA-config-versioning-19`): the history of *looking at* configuration.
 *
 * The module already wrote audit rows for the expensive, irreversible actions -
 * activation, rollback, export, import, shadow. Everything else was silent: a version
 * could be created and validated without a row, and anyone allowed to read could diff
 * two snapshots - which is the whole configuration of the installation - and leave no
 * trace at all. An access review of the control plane could answer "who changed it"
 * and not "who read it".
 *
 * The policy this service implements, deliberately and in one place:
 *
 * * **content reads are audited** - a diff, an apply plan, an export (already audited
 *   by the package service) and a package preview all return configuration *content*,
 *   which is the material an attacker came for;
 * * **metadata reads are not** - `GET /config-versions` and `GET /config-versions/:id`
 *   return row facts (version, status, author, integrity verdict), not setting values.
 *   Auditing a paginated list on every poll would bury the interesting rows under
 *   noise, which is a worse audit than a narrow one;
 * * **refusals are audited, best effort** - a rejected mutation is the shape a probing
 *   attempt has. It is recorded after the caller has been refused, and a failure to
 *   record is logged instead of turning the refusal into a 500: the operator's error
 *   message is the primary answer, the row is the evidence.
 *
 * Nothing here stores content. Metadata is ids, counts, codes and booleans, and the
 * audit policy sanitizes it again on the way in (secrets redacted, direct identifiers
 * pseudonymized, 16 KiB / 8 levels / 128 keys).
 */
@Injectable()
export class ConfigVersionAuditService {
  private readonly logger = new Logger(ConfigVersionAuditService.name);

  constructor(private readonly prisma: PrismaService) {}

  /**
   * A read that returned snapshot content. Strict: if the access cannot be recorded,
   * the caller does not get the configuration. A control plane whose reads are only
   * *sometimes* audited is a control plane whose audit cannot be relied on.
   */
  async recordContentRead(input: {
    readonly actorUserId: string | null;
    readonly entityType: 'config_version' | 'config_package';
    readonly entityId: string;
    readonly metadata: JsonValue;
  }): Promise<void> {
    await appendAuditLog(this.prisma, {
      action: auditLogActions.configVersionContentRead,
      entityType:
        input.entityType === 'config_package'
          ? auditLogEntityTypes.configPackage
          : auditLogEntityTypes.configVersion,
      entityId: input.entityId,
      metadata: input.metadata,
      actorUserId: input.actorUserId,
    });
  }

  /**
   * A mutation the module refused. The `reason` is the very code the caller was given,
   * so the audit row and the client's error message describe one event, not two.
   */
  async recordRefusal(input: {
    readonly actorUserId: string | null;
    readonly entityType: 'config_version' | 'config_package';
    readonly entityId: string;
    readonly metadata: JsonValue;
  }): Promise<void> {
    try {
      await appendAuditLog(this.prisma, {
        action: auditLogActions.configVersionAttemptRefused,
        entityType:
          input.entityType === 'config_package'
            ? auditLogEntityTypes.configPackage
            : auditLogEntityTypes.configVersion,
        entityId: input.entityId,
        metadata: input.metadata,
        actorUserId: input.actorUserId,
      });
    } catch (error) {
      // The caller is already being refused; failing the refusal again would replace a
      // precise 4xx with an opaque 500 and hide the original reason from the operator.
      this.logger.warn(
        `config-version refusal could not be audited: ${
          error instanceof Error ? error.message : String(error)
        }`,
      );
    }
  }
}
