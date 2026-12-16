import 'dotenv/config';
import type { PrismaService } from '../common/prisma/prisma.service';
import { PrincipalContextInvalidator } from '../common/principal-context/principal-context-invalidator.service';
import { createRedisClient } from '../common/redis/create-redis-client';
import { loadRedisConfiguration } from '../common/redis/load-redis-configuration';
import {
  auditLogActions,
  auditLogEntityTypes,
} from '../modules/audit-log/audit-log.constants';
import { recordAuditEntry } from '../modules/audit-log/record-audit-entry';
import { cliBudgetFor } from './safety/cli-command-manifest';
import { assertCliPageSize, createCliPrismaClient } from './safety/cli-database';
import { resolveCliInvocation } from './safety/cli-invocation';
import { runCliCommandWithAudit, safeCliErrorMessage, type CliAuditClient } from './safety/cli-operator-audit';
import { formatCliTarget, hasCliFlag } from './safety/cli-target';
import {
  computeSeedPlanFingerprint,
  seedDefaultRolePermissions,
  type SeedDefaultRolePermissionsResult,
} from '../modules/rbac/seed-default-role-permissions';
import {
  evaluateSeedApplyRequest,
  parseSeedCommandRequest,
} from '../modules/rbac/seeder-apply-intent';

/*
  Val 0 (finding M4/B1): existing installations were created before the system
  roles received their default permissions, so ADMIN/AGENT can be empty there.
  This one-off command fills the default role -> permission mapping for the seven
  system roles.

  W2.35 (`BA-rbac-08`): the command is additive, so re-running it restores links an
  administrator deleted on purpose. That is a policy decision, not routine
  maintenance, and it now needs the operator to say so:

    OPS_TARGET_ENVIRONMENT=staging ./ops/run-cli.sh seed-default-role-permissions --dry-run
      -> prints the plan and its fingerprint; writes nothing
    OPS_TARGET_ENVIRONMENT=staging ./ops/run-cli.sh seed-default-role-permissions \\
      --apply --reason "restore reviewed role defaults" --operator admin@example.invalid \\
      --confirm-target "seed-default-role-permissions@staging:<target-fingerprint>" \\
      --confirm=<plan-fingerprint>
      -> applies exactly the reviewed plan; refuses if the matrix changed since
    OPS_TARGET_ENVIRONMENT=staging ./ops/run-cli.sh seed-default-role-permissions \\
      --apply --reason "restore role defaults deliberately" --operator admin@example.invalid \\
      --confirm-target "seed-default-role-permissions@staging:<target-fingerprint>" --restore-defaults
      -> applies the defaults deliberately, including links removed on purpose

  Without one of those, the command refuses (exit code 2) and writes nothing.
*/

const refusedExitCode = 2;

type AppliedSeedResult = SeedDefaultRolePermissionsResult & Readonly<{ appliedFingerprint: string }>;

function printPlan(result: SeedDefaultRolePermissionsResult): void {
  for (const role of result.roles) {
    const created = role.roleCreated ? ' (role created)' : '';
    console.log(
      `${role.roleKey}${created}: existing ${role.existing}, ` +
        `would add ${role.added}` +
        (role.addedPermissionKeys.length === 0
          ? ''
          : ` [${[...role.addedPermissionKeys].sort().join(', ')}]`),
    );
  }
}

function seedLocalArguments(argv: readonly string[]): string[] {
  const commonValueFlags = new Set(['environment', 'reason', 'operator', 'confirm-target']);
  const commonBooleanFlags = new Set(['apply', 'allow-production']);
  const result: string[] = [];
  for (let index = 0; index < argv.length; index += 1) {
    const argument = argv[index]!;
    if (!argument.startsWith('--')) {
      result.push(argument);
      continue;
    }
    const separator = argument.indexOf('=');
    const name = argument.slice(2, separator < 0 ? undefined : separator);
    if (commonBooleanFlags.has(name)) continue;
    if (commonValueFlags.has(name)) {
      if (separator < 0 && argv[index + 1] !== undefined && !argv[index + 1]!.startsWith('--')) index += 1;
      continue;
    }
    result.push(argument);
  }
  return result;
}

async function main(
  argv: readonly string[] = process.argv.slice(2),
  env: NodeJS.ProcessEnv = process.env,
): Promise<number> {
  const invocation = resolveCliInvocation({
    command: 'seed-default-role-permissions',
    argv,
    env,
    databaseUrl: env.DATABASE_URL,
    confirmationFlag: 'confirm-target',
    additionalFlags: ['confirm', 'restore-defaults', 'dry-run'],
    supportsApply: true,
    supportsRemove: false,
  });
  const localArgv = seedLocalArguments(argv);
  const request = parseSeedCommandRequest(['node', 'seed-default-role-permissions.js', ...localArgv]);
  const explicitDryRun = hasCliFlag(argv, 'dry-run');
  if (invocation.apply && explicitDryRun) throw new Error('CLI_APPLY_AND_DRY_RUN_CONFLICT');
  if (!invocation.apply && request.kind === 'apply') throw new Error('CLI_APPLY_FLAG_REQUIRED');
  const connectionString = env.DATABASE_URL;
  if (!connectionString) throw new Error('CLI_DATABASE_URL_REQUIRED');
  const budget = cliBudgetFor('seed-default-role-permissions');
  assertCliPageSize('seed-default-role-permissions', 1, budget);
  const { prisma, stats } = createCliPrismaClient({ connectionString, command: 'seed-default-role-permissions', budget, env });
  const prismaService = prisma as unknown as PrismaService;
  console.error(`target: ${formatCliTarget(invocation.target)}`);
  const redisHandle: { client: ReturnType<typeof createRedisClient> | null } = { client: null };
  try {
    const plan = await seedDefaultRolePermissions(prismaService, { dryRun: true });
    const reviewedFingerprint = computeSeedPlanFingerprint(plan.roles);

    if (!invocation.apply) {
      printPlan(plan);
      console.log(`plan fingerprint: ${reviewedFingerprint}`);
      console.log(
        plan.addedTotal === 0
          ? 'dry run - nothing written; every default link already exists'
          : `dry run - nothing written; to apply use --apply --confirm=${reviewedFingerprint} --confirm-target "${invocation.expectedConfirmation}" --reason "<why>" --operator <admin>, or --apply --restore-defaults with the same common approval`,
      );
      return 0;
    }
    if (invocation.reason === null || invocation.operatorEmail === null || invocation.confirmation === null) {
      throw new Error('CLI_APPLY_AUTHORIZATION_INCOMPLETE');
    }
    const decision = evaluateSeedApplyRequest(request, reviewedFingerprint);
    if (!decision.allowed) {
      printPlan(plan);
      console.log(`plan fingerprint: ${reviewedFingerprint}`);
      console.error(`role_permission_seed_refused: ${decision.message}`);
      return refusedExitCode;
    }

    const applied = await runCliCommandWithAudit<AppliedSeedResult>(
      prisma as unknown as CliAuditClient,
      {
        command: 'seed-default-role-permissions',
        target: invocation.target,
        reason: invocation.reason,
        operatorEmail: invocation.operatorEmail,
        confirmation: invocation.confirmation,
        budget,
        databaseStats: stats,
        summarize: (result) => ({
          outcome: result.addedTotal > 0 ? 'completed' : 'completed',
          counts: { added: result.addedTotal, roles: result.roles.length },
        }),
        summarizeFailure: () => ({ outcome: 'failed', counts: { failed: 1 } }),
      },
      async ({ operatorUserId, operationId }) => {
        let invalidatePrincipals: ((userIds: readonly string[]) => Promise<unknown>) | undefined;
        try {
          const redis = createRedisClient(loadRedisConfiguration(env));
          redisHandle.client = redis;
          redis.on('error', (error: Error) => {
            console.warn(`role_permission_seed_redis_error type=${error.name}`);
          });
          const invalidator = new PrincipalContextInvalidator(prismaService, redis);
          invalidatePrincipals = async (userIds) => {
            let timeout: ReturnType<typeof setTimeout> | undefined;
            let timedOut = false;
            try {
              await Promise.race([
                invalidator.invalidateUsers(userIds),
                new Promise<void>((resolve) => {
                  timeout = setTimeout(() => { timedOut = true; resolve(); }, 5_000);
                }),
              ]);
              if (timedOut) console.warn(`role_permission_seed_invalidation_timeout users=${userIds.length}; durable authzVersion bump remains active`);
            } finally {
              if (timeout !== undefined) clearTimeout(timeout);
            }
          };
        } catch {
          console.warn('role_permission_seed_redis_unavailable; using durable authzVersion bumps without shared cache publication');
          invalidatePrincipals = async (userIds) => {
            await prismaService.user.updateMany({
              where: { id: { in: [...userIds] } },
              data: { authzVersion: { increment: 1 } },
            });
          };
        }

        const result = await seedDefaultRolePermissions(prismaService, {
          ...(invalidatePrincipals === undefined ? {} : { invalidatePrincipals }),
        });
        const appliedFingerprint = computeSeedPlanFingerprint(result.roles);
        if (appliedFingerprint !== reviewedFingerprint) {
          console.warn(`role_permission_seed_plan_drift reviewed=${reviewedFingerprint} applied=${appliedFingerprint}`);
        }
        for (const role of result.roles) {
          if (role.added === 0) continue;
          await recordAuditEntry(prismaService, {
            action: auditLogActions.rolePermissionReplace,
            entityType: auditLogEntityTypes.role,
            entityId: role.roleKey,
            actorUserId: operatorUserId,
            requestId: operationId,
            metadata: {
              roleKey: role.roleKey,
              addedPermissionKeys: [...role.addedPermissionKeys].sort(),
              via: 'seed-default-role-permissions',
              intent: decision.consent,
              planFingerprint: reviewedFingerprint,
            },
          });
        }
        return { ...result, appliedFingerprint };
      },
    );
    printPlan(applied);
    console.log(
      `roles updated: ${applied.addedTotal > 0 ? '' : 'none, '}${applied.addedTotal} permission link(s) added ` +
        `(intent: ${decision.consent}, plan: ${reviewedFingerprint})`,
    );
    const snapshot = stats();
    if (snapshot.elapsedMs > budget.maxRuntimeMs || snapshot.statements > budget.maxStatements) throw new Error('CLI_EXECUTION_BUDGET_EXCEEDED');
    return 0;
  } finally {
    await prisma.$disconnect();
    redisHandle.client?.disconnect();
  }
}

main().then(
  (code) => process.exit(code),
  (error: unknown) => {
    console.error(safeCliErrorMessage(error));
    process.exit(1);
  },
);
