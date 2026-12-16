import 'dotenv/config';
import { writeFile } from 'node:fs/promises';
import { cliBudgetFor } from './safety/cli-command-manifest';
import { assertCliPageSize, createCliPrismaClient } from './safety/cli-database';
import { resolveCliInvocation } from './safety/cli-invocation';
import { safeCliErrorMessage } from './safety/cli-operator-audit';
import { formatCliTarget, readCliFlag } from './safety/cli-target';
import { classifyServiceFormPatternInventory } from '../modules/service-catalog/classify-service-form-pattern-inventory';

const command = 'classify-service-form-patterns';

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
  if (output !== null && output.length === 0) throw new Error('CLI_OUTPUT_PATH_REQUIRED');
  const connectionString = env.DATABASE_URL?.trim();
  if (!connectionString) throw new Error('CLI_DATABASE_URL_REQUIRED');
  const budget = cliBudgetFor(command);
  const pageSize = assertCliPageSize(command, 200, budget);
  const { prisma, stats } = createCliPrismaClient({ connectionString, command, budget, env });
  console.error(`target: ${formatCliTarget(invocation.target)}`);

  try {
    let formVersionCount = 0;
    let formsWithPatterns = 0;
    let safePatternCount = 0;
    let unsafePatternCount = 0;
    const patterns = [] as ReturnType<typeof classifyServiceFormPatternInventory>['patterns'][number][];
    let afterId: string | undefined;
    while (true) {
      const page = await prisma.formVersion.findMany({
        ...(afterId === undefined ? {} : { where: { id: { gt: afterId } } }),
        orderBy: { id: 'asc' },
        take: pageSize,
        select: { id: true, serviceId: true, version: true, status: true, schema: true },
      });
      const pageReport = classifyServiceFormPatternInventory(page);
      formVersionCount += pageReport.formVersionCount;
      formsWithPatterns += pageReport.formsWithPatterns;
      safePatternCount += pageReport.safePatternCount;
      unsafePatternCount += pageReport.unsafePatternCount;
      patterns.push(...pageReport.patterns);
      if (page.length < pageSize) break;
      afterId = page[page.length - 1]?.id;
    }
    const report = {
      formVersionCount,
      formsWithPatterns,
      patternCount: safePatternCount + unsafePatternCount,
      safePatternCount,
      unsafePatternCount,
      patterns,
    };
    const serialized = `${JSON.stringify(report, null, 2)}\n`;
    if (output !== null) {
      await writeFile(output, serialized, { flag: 'wx', mode: 0o600 });
    } else {
      process.stdout.write(serialized);
    }
    const snapshot = stats();
    if (snapshot.elapsedMs > budget.maxRuntimeMs || snapshot.statements > budget.maxStatements) {
      throw new Error('CLI_EXECUTION_BUDGET_EXCEEDED');
    }
    console.error(
      `service_form_pattern_inventory mode=read-only forms=${report.formVersionCount} patterns=${report.patternCount} safe=${report.safePatternCount} unsafe=${report.unsafePatternCount}`,
    );
    process.exitCode = report.unsafePatternCount === 0 ? 0 : 2;
  } finally {
    await prisma.$disconnect();
  }
}

void main().catch((error: unknown) => {
  console.error(`service_form_pattern_inventory failed: ${safeCliErrorMessage(error)}`);
  process.exitCode = 1;
});
