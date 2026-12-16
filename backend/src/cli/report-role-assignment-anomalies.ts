import { writeFile } from 'node:fs/promises';
import { analyzeRoleAssignments, type AssignmentInventoryRow } from '../common/principal-context/role-assignment-analyzer';
import { cliBudgetFor } from './safety/cli-command-manifest';
import { assertCliPageSize, createCliPrismaClient } from './safety/cli-database';
import { resolveCliInvocation } from './safety/cli-invocation';
import { safeCliErrorMessage } from './safety/cli-operator-audit';
import { formatCliTarget, readCliFlag } from './safety/cli-target';

const command = 'report-role-assignment-anomalies';

async function main(argv: readonly string[] = process.argv.slice(2), env: NodeJS.ProcessEnv = process.env): Promise<void> {
  const invocation = resolveCliInvocation({
    command,
    argv,
    env,
    databaseUrl: env.DATABASE_URL,
    additionalFlags: ['output'],
    supportsApply: false,
    supportsRemove: false,
  });
  const output = readCliFlag(argv, 'output');
  if (output === null || output.length === 0) throw new Error('CLI_OUTPUT_PATH_REQUIRED');
  const connectionString = env.DATABASE_URL?.trim();
  if (!connectionString) throw new Error('CLI_DATABASE_URL_REQUIRED');
  const budget = cliBudgetFor(command);
  const pageSize = assertCliPageSize(command, 1_000, budget);
  const { prisma, stats } = createCliPrismaClient({ connectionString, command, budget, env });
  console.error(`target: ${formatCliTarget(invocation.target)}`);

  try {
    const rows: AssignmentInventoryRow[] = [];
    let afterId: string | undefined;
    while (true) {
      const page = await prisma.userRole.findMany({
        ...(afterId === undefined ? {} : { where: { id: { gt: afterId } } }),
        select: {
          id: true,
          userId: true,
          roleId: true,
          organizationalUnitId: true,
          serviceId: true,
          role: { select: { key: true } },
          user: { select: { isActive: true, isLocalOnly: true } },
        },
        orderBy: { id: 'asc' },
        take: pageSize,
      });
      rows.push(...page.map((row) => ({
        id: row.id,
        userId: row.userId,
        roleId: row.roleId,
        roleKey: row.role.key,
        userIsActive: row.user.isActive,
        userIsLocalOnly: row.user.isLocalOnly,
        organizationalUnitId: row.organizationalUnitId,
        serviceId: row.serviceId,
      })));
      if (page.length < pageSize) break;
      afterId = page[page.length - 1]?.id;
    }
    const manifest = analyzeRoleAssignments(rows);
    await writeFile(output, `${JSON.stringify(manifest, null, 2)}\n`, { flag: 'wx', mode: 0o600 });
    const snapshot = stats();
    if (snapshot.elapsedMs > budget.maxRuntimeMs || snapshot.statements > budget.maxStatements) {
      throw new Error('CLI_EXECUTION_BUDGET_EXCEEDED');
    }
    console.log(`role_assignment_report rows=${manifest.rowCount} anomalies=${manifest.anomalies.length} mode=report-only`);
    process.exitCode = manifest.anomalies.length === 0 ? 0 : 2;
  } finally {
    await prisma.$disconnect();
  }
}

void main().catch((error: unknown) => {
  console.error(`role_assignment_report failed: ${safeCliErrorMessage(error)}`);
  process.exitCode = 1;
});
