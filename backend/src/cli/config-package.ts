import 'dotenv/config';
import { readFile, writeFile } from 'node:fs/promises';
import type { PrismaService } from '../common/prisma/prisma.service';
import { ConfigVersioningConfigurationLoader } from '../modules/config-versioning/config-versioning-configuration.loader';
import { isConfigVersioningError } from '../modules/config-versioning/config-versioning.error';
import { ConfigVersioningRepository } from '../modules/config-versioning/config-versioning.repository';
import { ConfigPackageService } from '../modules/config-versioning/package/config-package.service';
import type { StepUpPolicyService } from '../modules/security/step-up-policy.service';
import type { ConfigPackageImportReport } from '../modules/config-versioning/package/config-package.types';
import { parseConfigPackageMappings } from '../modules/config-versioning/package/parse-import-options';
import { applicationSettings } from '../modules/settings/definitions/application-settings';
import { createSettingsRegistry } from '../modules/settings/registry/create-settings-registry';
import { SettingsService } from '../modules/settings/settings.service';
import { cliBudgetFor } from './safety/cli-command-manifest';
import { createCliPrismaClient } from './safety/cli-database';
import { resolveCliInvocation } from './safety/cli-invocation';
import { runCliCommandWithAudit, safeCliErrorMessage, type CliAuditClient } from './safety/cli-operator-audit';
import { formatCliTarget, hasCliFlag, readCliFlag } from './safety/cli-target';

/*
  Paket 2.9 (K4): config packages from the command line (pipelines, servers
  without the admin UI). Same service as the HTTP API; import only ever
  creates a DRAFT version.

    OPS_TARGET_ENVIRONMENT=staging ./ops/run-cli.sh config-package export --version 12 [--include-environment-bound] [--out file.json]
    OPS_TARGET_ENVIRONMENT=staging ./ops/run-cli.sh config-package import --file pkg.json [--mappings map.json]
        [--apply-environment-bound] [--confirm-unsigned] [--notes "..."] [--dry-run]

  For stdin input, omit --file and pipe the package to the wrapper. The subcommand
  stays first; the wrapper injects the target flag after it.

  Exit codes: 0 ok, 1 invalid input / package rejected, 2 usage error,
  3 unresolved references (see the report).
*/


async function readStdin(): Promise<string> {
  const chunks: Buffer[] = [];
  for await (const chunk of process.stdin) chunks.push(Buffer.from(chunk as Buffer));
  return Buffer.concat(chunks).toString('utf8');
}

export function formatImportReport(report: ConfigPackageImportReport): string[] {
  const lines = [
    `source=${report.header.sourceEnvironment || '?'} version=${report.header.sourceVersion} exported=${report.header.exportedAt}`,
    `checksum=ok signature=${report.signature}`,
    `settings: applied=${report.settings.applied.length} env_bound_skipped=${report.settings.skippedEnvironmentBound.length} unknown_skipped=${report.settings.skippedUnknown.length}`,
  ];
  if (report.created.calendars.length || report.created.slaProfiles.length) {
    lines.push(`created: calendars=[${report.created.calendars.join(', ')}] slaProfiles=[${report.created.slaProfiles.join(', ')}]`);
  }
  for (const [kind, keys] of Object.entries(report.skipped)) {
    if (keys.length > 0) lines.push(`skipped ${kind}: ${keys.join(', ')}`);
  }
  for (const item of report.items.filter((entry) => entry.status !== 'resolved')) {
    lines.push(`${item.blocking ? 'BLOCKING ' : ''}${item.status} ${item.kind} "${item.key}" used by ${item.usedBy.join(', ')}`);
  }
  lines.push(`blocking=${report.blockingCount} can_import=${report.canImport}`);
  return lines;
}

function cliStepUpPolicy(): StepUpPolicyService {
  return {
    assertConfirmed: async () => 'cli' as const,
  } as unknown as StepUpPolicyService;
}

async function main(
  argv: readonly string[] = process.argv.slice(2),
  env: NodeJS.ProcessEnv = process.env,
): Promise<number> {
  const command = argv[0];
  if (command !== 'export' && command !== 'import') {
    console.error('Usage: config-package export --environment <env> --version <n> | import [--file f] [--apply ...]');
    return 2;
  }
  const invocation = resolveCliInvocation({
    command: 'config-package',
    argv: argv.slice(1),
    env,
    databaseUrl: env.DATABASE_URL,
    additionalFlags: ['version', 'include-environment-bound', 'out', 'file', 'mappings', 'apply-environment-bound', 'confirm-unsigned', 'dry-run', 'notes'],
    supportsApply: command === 'import',
    supportsRemove: false,
  });
  const explicitDryRun = hasCliFlag(argv.slice(1), 'dry-run');
  if (invocation.apply && explicitDryRun) throw new Error('CLI_APPLY_AND_DRY_RUN_CONFLICT');
  const connectionString = env.DATABASE_URL;
  if (!connectionString) throw new Error('CLI_DATABASE_URL_REQUIRED');
  const budget = cliBudgetFor('config-package');
  const { prisma: client, stats } = createCliPrismaClient({ connectionString, command: 'config-package', budget, env });
  const prisma = client as unknown as PrismaService;
  const registry = createSettingsRegistry(applicationSettings);
  const settings = new SettingsService(registry, prisma);
  const service = new ConfigPackageService(
    prisma,
    new ConfigVersioningRepository(prisma),
    settings,
    registry,
    new ConfigVersioningConfigurationLoader(settings),
    cliStepUpPolicy(),
  );
  console.error(`target: ${formatCliTarget(invocation.target)}`);
  try {
    if (command === 'export') {
      const version = Number(readCliFlag(argv.slice(1), 'version'));
      if (!Number.isInteger(version) || version < 1) throw new Error('CLI_CONFIG_VERSION_REQUIRED');
      const record = await client.configVersion.findUnique({ where: { version }, select: { id: true } });
      if (record === null) {
        console.error(`Config version ${version} not found`);
        return 1;
      }
      const result = await service.exportPackage(
        record.id,
        { includeEnvironmentBound: hasCliFlag(argv.slice(1), 'include-environment-bound') },
        null,
      );
      const json = `${JSON.stringify(result.body, null, 2)}\n`;
      const out = readCliFlag(argv.slice(1), 'out');
      if (out !== null && out.length === 0) throw new Error('CLI_OUTPUT_PATH_REQUIRED');
      if (out !== null) {
        await writeFile(out, json, { flag: 'wx', mode: 0o600 });
        console.error(`written ${out} (${result.fileName})`);
      } else {
        process.stdout.write(json);
      }
      if (stats().elapsedMs > budget.maxRuntimeMs || stats().statements > budget.maxStatements) throw new Error('CLI_EXECUTION_BUDGET_EXCEEDED');
      return 0;
    }

    const localArgv = argv.slice(1);
    const file = readCliFlag(localArgv, 'file');
    if (file !== null && file.length === 0) throw new Error('CLI_INPUT_FILE_REQUIRED');
    const raw: unknown = JSON.parse(file ? await readFile(file, 'utf8') : await readStdin());
    const mappingsFile = readCliFlag(localArgv, 'mappings');
    const options = {
      mappings: parseConfigPackageMappings(mappingsFile ? await readFile(mappingsFile, 'utf8') : undefined),
      applyEnvironmentBound: hasCliFlag(localArgv, 'apply-environment-bound'),
      confirmUnsigned: hasCliFlag(localArgv, 'confirm-unsigned'),
    };
    const report = await service.previewImport(raw, options);
    for (const line of formatImportReport(report)) console.log(line);
    if (!report.canImport) return 3;
    if (!invocation.apply) {
      console.log('[dry-run] preview only; nothing imported.');
      console.log(`To create a DRAFT: --apply --reason "<why>" --operator <admin> --confirm "${invocation.expectedConfirmation}"`);
      return 0;
    }
    if (invocation.reason === null || invocation.operatorEmail === null || invocation.confirmation === null) {
      throw new Error('CLI_APPLY_AUTHORIZATION_INCOMPLETE');
    }
    const created = await runCliCommandWithAudit<Awaited<ReturnType<ConfigPackageService['importPackage']>>>(
      client as unknown as CliAuditClient,
      {
        command: 'config-package',
        target: invocation.target,
        reason: invocation.reason,
        operatorEmail: invocation.operatorEmail,
        confirmation: invocation.confirmation,
        budget,
        databaseStats: stats,
        summarize: (result) => ({ outcome: 'completed', counts: { versions: 1, version: result.version } }),
      },
      ({ operatorUserId }) => service.importPackage(
        raw,
        { ...options, releaseNotes: readCliFlag(localArgv, 'notes') ?? invocation.reason ?? undefined },
        operatorUserId,
      ),
    );
    console.log(`created DRAFT version ${created.version} (${created.id}); validate and activate it in the admin UI.`);
    if (stats().elapsedMs > budget.maxRuntimeMs || stats().statements > budget.maxStatements) throw new Error('CLI_EXECUTION_BUDGET_EXCEEDED');
    return 0;
  } catch (error) {
    if (isConfigVersioningError(error)) {
      console.error(error.code);
      for (const detail of error.details ?? []) console.error(`  ${detail.path}: ${detail.message}`);
      return 1;
    }
    if (error instanceof SyntaxError) {
      console.error('CLI_CONFIG_PACKAGE_JSON_INVALID');
      return 1;
    }
    throw error;
  } finally {
    await client.$disconnect();
  }
}

if (require.main === module) {
  main().then(
    (code) => process.exit(code),
    (error: unknown) => {
      console.error(safeCliErrorMessage(error));
      process.exit(1);
    },
  );
}
