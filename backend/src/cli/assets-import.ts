import 'dotenv/config';
import { readFileSync } from 'node:fs';
import type { PrismaService } from '../common/prisma/prisma.service';
import { auditLogEntityTypes } from '../modules/audit-log/audit-log.constants';
import { recordAuditEntry } from '../modules/audit-log/record-audit-entry';
import { AssetAccessService } from '../modules/assets/asset-access.service';
import { applicationSettings } from '../modules/settings/definitions/application-settings';
import { createSettingsRegistry } from '../modules/settings/registry/create-settings-registry';
import { SettingsService } from '../modules/settings/settings.service';
import { AssetError } from '../modules/assets/assets.constants';
import type { AssetsService } from '../modules/assets/assets.service';
import { AssetImportService } from '../modules/assets/import/asset-import.service';
import { cliBudgetFor } from './safety/cli-command-manifest';
import { assertCliPageSize, createCliPrismaClient } from './safety/cli-database';
import { resolveCliInvocation } from './safety/cli-invocation';
import { runCliCommandWithAudit, safeCliErrorMessage, sanitizeCliReason, type CliAuditClient } from './safety/cli-operator-audit';
import { formatCliTarget, hasCliFlag, readCliFlag } from './safety/cli-target';

/*
  Paket 3.2 (§11): mass import through AssetImportService. Preview is transient
  and is discarded unless the explicit --apply is approved; service-owned
  all-or-nothing and checkpointed 200-row boundaries remain unchanged.
*/

const command = 'assets-import';

async function readInput(file: string): Promise<Buffer> {
  if (file !== '-') return readFileSync(file);
  const chunks: Buffer[] = [];
  for await (const chunk of process.stdin) chunks.push(chunk as Buffer);
  return Buffer.concat(chunks);
}

function parseMapping(value: string | null): (string | null)[] | undefined {
  if (value === null) return undefined;
  let parsed: unknown;
  try {
    parsed = JSON.parse(value);
  } catch {
    throw new Error('CLI_MAPPING_JSON_INVALID');
  }
  if (!Array.isArray(parsed) || !parsed.every((entry) => entry === null || typeof entry === 'string')) {
    throw new Error('CLI_MAPPING_SHAPE_INVALID');
  }
  return parsed as (string | null)[];
}

async function main(argv: readonly string[] = process.argv.slice(2), env: NodeJS.ProcessEnv = process.env): Promise<number> {
  const invocation = resolveCliInvocation({
    command,
    argv,
    env,
    databaseUrl: env.DATABASE_URL,
    additionalFlags: ['type', 'file', 'name', 'mode', 'all-or-nothing', 'mapping', 'dry-run'],
    supportsRemove: false,
  });
  const explicitDryRun = hasCliFlag(argv, 'dry-run');
  if (invocation.apply && explicitDryRun) throw new Error('CLI_APPLY_AND_DRY_RUN_CONFLICT');
  const typeKey = readCliFlag(argv, 'type');
  const file = readCliFlag(argv, 'file');
  if (typeKey === null || typeKey.length === 0 || file === null || file.length === 0) {
    throw new Error('CLI_USAGE:--type-and-file-required');
  }
  const fileName = readCliFlag(argv, 'name') ?? (file === '-' ? 'stdin.xlsx' : file.split(/[\\/]/).pop() ?? 'import.xlsx');
  const rawMode = (readCliFlag(argv, 'mode') ?? 'create').toLowerCase();
  if (rawMode !== 'create' && rawMode !== 'upsert') throw new Error('CLI_IMPORT_MODE_INVALID');
  const mode = rawMode === 'upsert' ? 'UPSERT' : 'CREATE_ONLY';
  const mapping = parseMapping(readCliFlag(argv, 'mapping'));
  const allOrNothing = hasCliFlag(argv, 'all-or-nothing');
  const buffer = await readInput(file);
  const budget = cliBudgetFor(command);
  assertCliPageSize(command, 200, budget);
  const connectionString = env.DATABASE_URL;
  if (!connectionString) throw new Error('CLI_DATABASE_URL_REQUIRED');
  const { prisma, stats } = createCliPrismaClient({ connectionString, command, budget, env });
  console.error(`target: ${formatCliTarget(invocation.target)}`);

  try {
    const type = await prisma.assetType.findFirst({ where: { key: typeKey }, select: { id: true } });
    if (type === null) {
      console.error(`Unknown asset type "${typeKey}". Known: ${(await prisma.assetType.findMany({ select: { key: true } })).map((row) => row.key).join(', ')}`);
      return 1;
    }
    const database = prisma as unknown as PrismaService;
    const settings = new SettingsService(createSettingsRegistry(applicationSettings), database);
    const access = new AssetAccessService(database, settings);
    const service = new AssetImportService(database, access, {} as AssetsService);
    const run = async (operatorUserId: string | null) => {
      const actor = { userId: operatorUserId, scope: { all: true as const } };
      const preview = await service.preview(
        { fileName, buffer },
        { typeId: type.id, mode, allOrNothing, mapping },
        actor,
      );
      console.log(`Columns: ${preview.headers.map((header, index) => `${header} → ${preview.mapping[index] ?? '(ignored)'}`).join(' | ')}`);
      console.log(`Preview ${preview.id}: ${JSON.stringify(preview.totals)}`);
      for (const error of preview.errors.slice(0, 30)) {
        console.log(`  row ${error.row}, ${error.column ?? '-'}: ${error.code}`);
      }
      if (preview.errorCount > 30) console.log(`  … ${preview.errorCount - 30} more errors`);
      if (preview.duplicateOfJobId) console.log(`Same file was already imported (job ${preview.duplicateOfJobId}); new rows are skipped.`);
      if (!invocation.apply) {
        await service.discard(preview.id, actor);
        console.log('Dry run: preview discarded; no import applied.');
        return { code: preview.errorCount > 0 ? 3 : 0, preview, applied: null as null | Record<string, number> };
      }
      if (allOrNothing && preview.errorCount > 0) {
        await service.discard(preview.id, actor);
        console.error('All-or-nothing: the file has errors, nothing applied.');
        return { code: 3, preview, applied: null as null | Record<string, number> };
      }
      const result = await service.apply(preview.id, actor);
      await recordAuditEntry(prisma as unknown as PrismaService, {
        action: 'asset.import.cli',
        entityType: auditLogEntityTypes.assetImport,
        entityId: preview.id,
        actorUserId: operatorUserId,
        metadata: { reason: sanitizeCliReason(invocation.reason ?? ''), fileName, mode, ...result.applied } as never,
      });
      console.log(`Applied: ${JSON.stringify(result.applied)} (status ${result.status})`);
      for (const failure of result.failures.slice(0, 30)) console.log(`  row ${failure.row}: ${failure.code}`);
      return {
        code: result.status === 'APPLIED' ? (preview.errorCount > 0 ? 3 : 0) : 1,
        preview,
        applied: result.applied as Record<string, number>,
      };
    };

    let result;
    if (invocation.apply) {
      if (invocation.reason === null || invocation.operatorEmail === null || invocation.confirmation === null) {
        throw new Error('CLI_APPLY_AUTHORIZATION_INCOMPLETE');
      }
      result = await runCliCommandWithAudit<Awaited<ReturnType<typeof run>>>(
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
            outcome: value.code === 0 ? 'completed' : 'failed',
            counts: {
              rows: value.applied?.rows ?? 0,
              created: value.applied?.created ?? 0,
              updated: value.applied?.updated ?? 0,
              errors: value.preview.errorCount,
            },
          }),
          summarizeFailure: () => ({ outcome: 'failed', counts: { rows: 0, failed: 1 } }),
        },
        async ({ operatorUserId }) => run(operatorUserId),
      );
    } else {
      result = await run(null);
    }
    if (stats().elapsedMs > budget.maxRuntimeMs || stats().statements > budget.maxStatements) {
      throw new Error('CLI_EXECUTION_BUDGET_EXCEEDED');
    }
    return result.code;
  } catch (error) {
    if (error instanceof AssetError) {
      console.error(error.code);
      return 1;
    }
    throw error;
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
