import 'dotenv/config';
import { appendAuditLog } from '../modules/audit-log/append-audit-log';
import { auditLogActions, auditLogEntityTypes } from '../modules/audit-log/audit-log.constants';
import {
  decryptLicenseKey,
  encryptLicenseKey,
  needsLicenseRekey,
  readLicenseKeyCipherKey,
  readLicenseKeyDecryptionKeys,
} from '../modules/assets/asset-license-cipher';
import { cliBudgetFor } from './safety/cli-command-manifest';
import { assertCliPageSize, createCliPrismaClient } from './safety/cli-database';
import { resolveCliInvocation } from './safety/cli-invocation';
import { runCliCommandWithAudit, safeCliErrorMessage, type CliAuditClient } from './safety/cli-operator-audit';
import { formatCliTarget, hasCliFlag } from './safety/cli-target';

/*
  Paket 4.1 (§5): one-off licence-key re-encryption. The default is a dry run;
  writes require the shared target/operator approval and remain compare-and-set,
  audited in one per-row transaction, idempotent and safe to resume.
*/

const command = 'rekey-asset-licenses';

type RekeyCounts = { checked: number; current: number; rekeyed: number; failed: number; changed: number };

async function main(argv: readonly string[] = process.argv.slice(2), env: NodeJS.ProcessEnv = process.env): Promise<number> {
  const invocation = resolveCliInvocation({
    command,
    argv,
    env,
    databaseUrl: env.DATABASE_URL,
    additionalFlags: ['dry-run'],
    supportsRemove: false,
  });
  const explicitDryRun = hasCliFlag(argv, 'dry-run');
  if (invocation.apply && explicitDryRun) throw new Error('CLI_APPLY_AND_DRY_RUN_CONFLICT');
  const connectionString = env.DATABASE_URL;
  if (!connectionString) throw new Error('CLI_DATABASE_URL_REQUIRED');
  const current = readLicenseKeyCipherKey();
  if (current === null) throw new Error('MFA_ENCRYPTION_KEY_REQUIRED');
  const keys = readLicenseKeyDecryptionKeys();
  const budget = cliBudgetFor(command);
  const pageSize = assertCliPageSize(command, 1_000, budget);
  const { prisma, stats } = createCliPrismaClient({ connectionString, command, budget, env });
  console.error(`target: ${formatCliTarget(invocation.target)}`);

  const scan = async (operatorUserId: string | null, operationId?: string): Promise<RekeyCounts> => {
    const counts: RekeyCounts = { checked: 0, current: 0, rekeyed: 0, failed: 0, changed: 0 };
    let afterId: string | undefined;
    while (true) {
      const rows = await prisma.softwareLicense.findMany({
        where: { keyEncrypted: { not: null }, ...(afterId === undefined ? {} : { id: { gt: afterId } }) },
        orderBy: { id: 'asc' },
        take: pageSize,
        select: { id: true, keyEncrypted: true },
      });
      for (const row of rows) {
        counts.checked += 1;
        const stored = row.keyEncrypted as string;
        if (!needsLicenseRekey(stored)) {
          counts.current += 1;
          continue;
        }
        let plain: string;
        try {
          plain = decryptLicenseKey(stored, keys);
        } catch {
          counts.failed += 1;
          console.error(`licence ${row.id}: cannot be decrypted with the current or legacy key - left unchanged`);
          continue;
        }
        if (!invocation.apply) {
          counts.rekeyed += 1;
          continue;
        }
        const updated = await prisma.$transaction(async (transaction) => {
          const result = await transaction.softwareLicense.updateMany({
            where: { id: row.id, keyEncrypted: stored },
            data: { keyEncrypted: encryptLicenseKey(plain, current) },
          });
          if (result.count > 0) {
            await appendAuditLog(transaction, {
              action: auditLogActions.assetLicenseSaved,
              entityType: auditLogEntityTypes.softwareLicense,
              entityId: row.id,
              actorUserId: operatorUserId,
              requestId: operationId,
              metadata: { via: 'rekey-asset-licenses', kdf: 'v2' } as never,
            });
          }
          return result.count;
        });
        if (updated === 0) counts.changed += 1;
        else counts.rekeyed += 1;
      }
      if (rows.length < pageSize) break;
      afterId = rows[rows.length - 1]?.id;
    }
    return counts;
  };

  try {
    let counts: RekeyCounts;
    if (invocation.apply) {
      if (invocation.reason === null || invocation.operatorEmail === null || invocation.confirmation === null) {
        throw new Error('CLI_APPLY_AUTHORIZATION_INCOMPLETE');
      }
      counts = await runCliCommandWithAudit<RekeyCounts>(
        prisma as unknown as CliAuditClient,
        {
          command,
          target: invocation.target,
          reason: invocation.reason,
          operatorEmail: invocation.operatorEmail,
          confirmation: invocation.confirmation,
          budget,
          databaseStats: stats,
          summarize: (result) => ({
            outcome: result.failed > 0 ? 'failed' : 'completed',
            counts: { checked: result.checked, current: result.current, rekeyed: result.rekeyed, failed: result.failed, changed: result.changed },
          }),
          summarizeFailure: () => ({ outcome: 'failed', counts: { failed: 1 } }),
        },
        ({ operatorUserId, operationId }) => scan(operatorUserId, operationId),
      );
    } else {
      counts = await scan(null);
      console.log(`To apply: --apply --reason "<why>" --operator <admin> --confirm "${invocation.expectedConfirmation}"`);
    }
    const snapshot = stats();
    if (snapshot.elapsedMs > budget.maxRuntimeMs || snapshot.statements > budget.maxStatements) throw new Error('CLI_EXECUTION_BUDGET_EXCEEDED');
    const verb = invocation.apply ? 're-encrypted' : 'would re-encrypt';
    console.log(
      `checked ${counts.checked}: ${counts.current} already v2, ${verb} ${counts.rekeyed}, ` +
        `${counts.changed} changed meanwhile (re-run), ${counts.failed} unreadable`,
    );
    return counts.failed > 0 ? 1 : 0;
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
