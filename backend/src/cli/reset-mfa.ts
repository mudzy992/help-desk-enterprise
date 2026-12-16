import 'dotenv/config';
import { SessionRevocationStore } from '../modules/authentication/session-revocation.store';
import { authenticationConstants } from '../modules/authentication/authentication.constants';
import { auditLogActions, auditLogEntityTypes } from '../modules/audit-log/audit-log.constants';
import { appendAuditLog } from '../modules/audit-log/append-audit-log';
import { createRedisClient } from '../common/redis/create-redis-client';
import { loadRedisConfiguration } from '../common/redis/load-redis-configuration';
import { cliBudgetFor } from './safety/cli-command-manifest';
import { assertCliPageSize, createCliPrismaClient } from './safety/cli-database';
import { resolveCliInvocation } from './safety/cli-invocation';
import { runCliCommandWithAudit, safeCliErrorMessage, sanitizeCliReason, type CliAuditClient } from './safety/cli-operator-audit';
import { formatCliTarget, readCliFlag } from './safety/cli-target';

/*
  Server-side MFA recovery. The default is a read-only plan; a reset needs an
  active administrator, reason and target-bound approval. MFA/recovery-code and
  session mutations plus the domain audit row commit together; Redis revocation
  follows the durable transaction.
*/

const command = 'reset-mfa';

type MfaResetResult = Readonly<{
  recoveryCodes: number;
  mfaRecords: number;
  sessions: number;
  redisRevoked: boolean;
}>;

async function main(argv: readonly string[] = process.argv.slice(2), env: NodeJS.ProcessEnv = process.env): Promise<number> {
  const invocation = resolveCliInvocation({
    command,
    argv,
    env,
    databaseUrl: env.DATABASE_URL,
    additionalFlags: ['email'],
    supportsRemove: false,
  });
  const email = readCliFlag(argv, 'email')?.toLowerCase() ?? null;
  if (email === null || email.length > 254 || !/^[^@\s]+@[^@\s]+$/u.test(email)) {
    throw new Error('CLI_EMAIL_REQUIRED_OR_INVALID');
  }
  const connectionString = env.DATABASE_URL;
  if (!connectionString) throw new Error('CLI_DATABASE_URL_REQUIRED');
  const budget = cliBudgetFor(command);
  const sessionLimit = assertCliPageSize(command, budget.maxRowsPerChunk, budget);
  const { prisma, stats } = createCliPrismaClient({ connectionString, command, budget, env });
  console.error(`target: ${formatCliTarget(invocation.target)}`);

  try {
    if (!invocation.apply) {
      const user = await prisma.user.findFirst({
        where: { email: { equals: email, mode: 'insensitive' } },
        select: { id: true },
      });
      if (user === null) throw new Error('CLI_MFA_TARGET_NOT_FOUND');
      console.log('Dry run: would delete enrolled MFA/recovery codes and revoke active sessions for the matched account.');
      console.log(`To apply: --apply --reason "<why>" --operator <admin> --confirm "${invocation.expectedConfirmation}"`);
      return 0;
    }
    if (invocation.reason === null || invocation.operatorEmail === null || invocation.confirmation === null) {
      throw new Error('CLI_APPLY_AUTHORIZATION_INCOMPLETE');
    }
    const result = await runCliCommandWithAudit<MfaResetResult>(
      prisma as unknown as CliAuditClient,
      {
        command,
        target: invocation.target,
        reason: invocation.reason,
        operatorEmail: invocation.operatorEmail,
        confirmation: invocation.confirmation,
        budget,
        databaseStats: stats,
        summarize: (value) => ({
          outcome: 'completed',
          counts: {
            recoveryCodes: value.recoveryCodes,
            mfaRecords: value.mfaRecords,
            sessions: value.sessions,
            redisRevoked: value.redisRevoked ? 1 : 0,
          },
        }),
      },
      async ({ operatorUserId, operationId }) => {
        const user = await prisma.user.findFirst({
          where: { email: { equals: email, mode: 'insensitive' } },
          select: { id: true },
        });
        if (user === null) throw new Error('CLI_MFA_TARGET_NOT_FOUND');
        const reason = sanitizeCliReason(invocation.reason as string);
        const counts = await prisma.$transaction(async (transaction) => {
          const activeSessionWhere = { userId: user.id, revokedAt: null };
          const activeSessionCount = await transaction.userSession.count({ where: activeSessionWhere });
          if (activeSessionCount > sessionLimit) {
            throw new Error('CLI_MFA_SESSION_LIMIT_EXCEEDED');
          }
          const activeSessions = await transaction.userSession.findMany({
            where: activeSessionWhere,
            orderBy: { id: 'asc' },
            take: sessionLimit,
            select: { id: true },
          });
          const recoveryCodes = await transaction.userMfaRecoveryCode.deleteMany({ where: { userId: user.id } });
          const mfaRecords = await transaction.userMfa.deleteMany({ where: { userId: user.id } });
          const sessions = activeSessions.length === 0
            ? { count: 0 }
            : await transaction.userSession.updateMany({
                where: { userId: user.id, id: { in: activeSessions.map((session) => session.id) }, revokedAt: null },
                data: { revokedAt: new Date(), revokedReason: 'mfa_reset' },
              });
          await appendAuditLog(transaction, {
            action: auditLogActions.authMfaReset,
            entityType: auditLogEntityTypes.user,
            entityId: user.id,
            actorUserId: operatorUserId,
            requestId: operationId,
            metadata: { reason, via: 'server' } as never,
          });
          return { recoveryCodes: recoveryCodes.count, mfaRecords: mfaRecords.count, sessions: sessions.count };
        });
        let redisRevoked = false;
        let redis: ReturnType<typeof createRedisClient> | null = null;
        try {
          redis = createRedisClient(loadRedisConfiguration(env));
          await new SessionRevocationStore(redis).revokeAllForUser(user.id, authenticationConstants.sessionTtlSeconds);
          redisRevoked = true;
        } catch {
          console.warn('Sessions revoked in PostgreSQL; Redis cutoff was not written (active tokens expire within the configured session TTL).');
        } finally {
          redis?.disconnect();
        }
        return { ...counts, redisRevoked };
      },
    );
    console.log(`MFA reset: ${result.mfaRecords} MFA record(s), ${result.recoveryCodes} recovery code(s), ${result.sessions} active session(s) revoked.`);
    const snapshot = stats();
    if (snapshot.elapsedMs > budget.maxRuntimeMs || snapshot.statements > budget.maxStatements) throw new Error('CLI_EXECUTION_BUDGET_EXCEEDED');
    return 0;
  } finally {
    await prisma.$disconnect();
  }
}

void main().then(
  (code) => process.exit(code),
  (error: unknown) => {
    console.error(safeCliErrorMessage(error));
    process.exit(1);
  },
);
