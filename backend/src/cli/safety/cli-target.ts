import {
  fingerprintDatabaseTarget,
  parseDatabaseTarget as parseCommonDatabaseTarget,
  type DatabaseTarget,
} from '../../common/database/database-target';

export type { DatabaseTarget };

export function parseDatabaseTarget(connectionString: string): DatabaseTarget {
  try {
    return parseCommonDatabaseTarget(connectionString);
  } catch (error) {
    if (error instanceof Error && error.message === 'DATABASE_TARGET_URL_INCOMPLETE') {
      throw new CliInvocationError('CLI_DATABASE_URL_INCOMPLETE');
    }
    throw new CliInvocationError('CLI_DATABASE_URL_INVALID');
  }
}

/*
  W1.5 (`BA-xcut-08`) introduced the target contract; W1.17 applies it to every
  operational CLI. A target is (declared environment, host, port, database,
  fingerprint), never a database URL. Credentials and URL query values are not
  part of the fingerprint, display, confirmation or audit metadata.
*/

export const cliEnvironments = ['development', 'staging', 'production'] as const;
export type CliEnvironment = (typeof cliEnvironments)[number];

export type CliTarget = DatabaseTarget &
  Readonly<{ environment: CliEnvironment; fingerprint: string }>;

export class CliInvocationError extends Error {
  constructor(
    readonly reason: string,
    readonly exitCode = 2,
  ) {
    super(reason);
    this.name = 'CliInvocationError';
  }
}

/** `null` = absent, `''` = present without a value; duplicates are refusals. */
export function readCliFlag(argv: readonly string[], name: string): string | null {
  const flag = `--${name}`;
  const equalsPrefix = `${flag}=`;
  const indexes = argv.flatMap((argument, index) =>
    argument === flag || argument.startsWith(equalsPrefix) ? [index] : [],
  );
  if (indexes.length === 0) return null;
  if (indexes.length > 1) throw new CliInvocationError('CLI_DUPLICATE_FLAG');
  const index = indexes[0]!;
  const argument = argv[index]!;
  if (argument.startsWith(equalsPrefix)) return argument.slice(equalsPrefix.length).trim();
  const value = argv[index + 1];
  return value !== undefined && !value.startsWith('--') ? value.trim() : '';
}

export function hasCliFlag(argv: readonly string[], name: string): boolean {
  const flag = `--${name}`;
  const indexes = argv.filter((argument) => argument === flag || argument.startsWith(`${flag}=`));
  if (indexes.length > 1) throw new CliInvocationError('CLI_DUPLICATE_FLAG');
  if (indexes.length === 1 && indexes[0] !== flag) {
    throw new CliInvocationError('CLI_BOOLEAN_FLAG_HAS_VALUE');
  }
  return indexes.length === 1;
}

export function fingerprintTarget(target: DatabaseTarget): string {
  return fingerprintDatabaseTarget(target);
}

/** The target environment is declared, never guessed from a host name. */
export function resolveCliTarget(input: {
  readonly argv: readonly string[];
  readonly env: NodeJS.ProcessEnv;
  readonly databaseUrl: string | undefined;
}): CliTarget {
  const argument = readCliFlag(input.argv, 'environment');
  const declared = argument ?? (input.env.CLI_ENVIRONMENT?.trim() || null);
  if (declared === null || declared.length === 0) {
    throw new CliInvocationError('CLI_ENVIRONMENT_REQUIRED');
  }
  if (!(cliEnvironments as readonly string[]).includes(declared)) {
    const safeValue = declared.replace(/[^a-zA-Z0-9_-]/gu, '_').slice(0, 32);
    throw new CliInvocationError(`CLI_ENVIRONMENT_INVALID:${safeValue}`);
  }
  const environment = declared as CliEnvironment;
  const nodeEnv = (input.env.NODE_ENV ?? '').trim().toLowerCase();
  if (nodeEnv === 'production' && environment !== 'production') {
    throw new CliInvocationError(`CLI_ENVIRONMENT_MISMATCH:${environment}:NODE_ENV=production`);
  }
  const deploymentEnv = (input.env.DEPLOYMENT_ENV ?? '').trim().toLowerCase();
  if (deploymentEnv.length > 0) {
    if (!(cliEnvironments as readonly string[]).includes(deploymentEnv)) {
      throw new CliInvocationError('CLI_DEPLOYMENT_ENV_INVALID');
    }
    if (environment !== deploymentEnv) {
      throw new CliInvocationError(`CLI_ENVIRONMENT_MISMATCH:${environment}:DEPLOYMENT_ENV=${deploymentEnv}`);
    }
  }
  if (input.databaseUrl === undefined || input.databaseUrl.trim().length === 0) {
    throw new CliInvocationError('CLI_DATABASE_URL_REQUIRED');
  }
  let target: DatabaseTarget;
  try {
    target = parseDatabaseTarget(input.databaseUrl);
  } catch (error) {
    if (error instanceof CliInvocationError) throw error;
    throw new CliInvocationError('CLI_DATABASE_URL_INVALID');
  }
  return { ...target, environment, fingerprint: fingerprintTarget(target) };
}

export function confirmationPhrase(input: {
  readonly command: string;
  readonly target: Pick<CliTarget, 'environment' | 'fingerprint'>;
}): string {
  return `${input.command}@${input.target.environment}:${input.target.fingerprint}`;
}

export function formatCliTarget(target: CliTarget): string {
  return `${target.environment} ${target.host}:${target.port}/${target.database} (${target.fingerprint})`;
}
