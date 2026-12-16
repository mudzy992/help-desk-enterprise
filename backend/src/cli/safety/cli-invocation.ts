import {
  CliInvocationError,
  confirmationPhrase,
  hasCliFlag,
  readCliFlag,
  resolveCliTarget,
  type CliTarget,
} from './cli-target';

/*
  W1.5 (`BA-xcut-08`) is the common approval contract for an operational write:
  dry-run by default; explicit --apply; reason; active admin; target-bound typed
  confirmation; and --allow-production when a command permits production.
*/
export const cliReasonMinimumLength = 5;

const baseFlags = [
  'environment', 'apply', 'remove', 'reason', 'operator', 'confirm',
  'allow-production', 'help',
] as const;

export type CliInvocation = Readonly<{
  readonly command: string;
  readonly target: CliTarget;
  readonly apply: boolean;
  readonly remove: boolean;
  readonly reason: string | null;
  readonly operatorEmail: string | null;
  readonly confirmation: string | null;
  readonly expectedConfirmation: string;
}>;

/**
 * Parse and authorize one operational database command. Read-only callers use
 * the same target resolution but set supportsApply=false; they never need an
 * operator, reason or step-up phrase. `additionalFlags` admits command-local
 * flags, which remain validated by the owning command.
 */
export function resolveCliInvocation(input: {
  readonly command: string;
  readonly argv: readonly string[];
  readonly env: NodeJS.ProcessEnv;
  readonly databaseUrl: string | undefined;
  readonly additionalFlags?: readonly string[];
  readonly supportsRemove?: boolean;
  readonly supportsApply?: boolean;
  readonly productionPolicy?: 'allow' | 'deny';
  /** A command with an independent plan fingerprint may reserve --confirm. */
  readonly confirmationFlag?: string;
}): CliInvocation {
  const confirmationFlag = (input.confirmationFlag ?? 'confirm').replace(/^--/u, '');
  assertKnownFlags(input.argv, input.additionalFlags ?? [], confirmationFlag);
  const apply = hasCliFlag(input.argv, 'apply');
  const remove = hasCliFlag(input.argv, 'remove');
  const allowProduction = hasCliFlag(input.argv, 'allow-production');
  const target = resolveCliTarget({ argv: input.argv, env: input.env, databaseUrl: input.databaseUrl });

  if (remove && input.supportsRemove === false) {
    throw new CliInvocationError(`CLI_COMMAND_HAS_NO_REMOVE_MODE:${input.command}`);
  }
  if (remove && !apply) throw new CliInvocationError('CLI_REMOVE_REQUIRES_APPLY');
  if (apply && input.supportsApply === false) {
    throw new CliInvocationError(`CLI_COMMAND_READ_ONLY:${input.command}`);
  }
  if (!apply && allowProduction) throw new CliInvocationError('CLI_ALLOW_PRODUCTION_REQUIRES_APPLY');
  if (
    input.productionPolicy === 'deny' &&
    (target.environment === 'production' || input.env.NODE_ENV?.trim() === 'production' || allowProduction)
  ) {
    throw new CliInvocationError('CLI_PRODUCTION_FORBIDDEN');
  }

  const expectedConfirmation = confirmationPhrase({ command: input.command, target });
  if (!apply) {
    if (
      readCliFlag(input.argv, 'reason') !== null ||
      readCliFlag(input.argv, 'operator') !== null ||
      readCliFlag(input.argv, confirmationFlag) !== null
    ) {
      throw new CliInvocationError('CLI_APPROVAL_FLAGS_REQUIRE_APPLY');
    }
    return {
      command: input.command,
      target,
      apply: false,
      remove: false,
      reason: null,
      operatorEmail: null,
      confirmation: null,
      expectedConfirmation,
    };
  }

  const reason = readCliFlag(input.argv, 'reason') ?? (input.env.CLI_REASON?.trim() || null);
  if (reason === null || reason.length < cliReasonMinimumLength) {
    throw new CliInvocationError(reason === null ? 'CLI_APPLY_REQUIRES_REASON' : `CLI_REASON_TOO_SHORT:${cliReasonMinimumLength}`);
  }
  const operatorEmail = readCliFlag(input.argv, 'operator') ?? (input.env.CLI_OPERATOR?.trim() || null);
  if (operatorEmail === null) throw new CliInvocationError('CLI_APPLY_REQUIRES_OPERATOR');
  if (!/^[^@\s]+@[^@\s]+$/u.test(operatorEmail)) throw new CliInvocationError('CLI_OPERATOR_INVALID');
  const confirmation = readCliFlag(input.argv, confirmationFlag);
  if (confirmation === null || confirmation.length === 0) {
    throw new CliInvocationError(
      confirmationFlag === 'confirm'
        ? 'CLI_APPLY_REQUIRES_CONFIRMATION'
        : `CLI_APPLY_REQUIRES_CONFIRMATION:--${confirmationFlag}`,
    );
  }
  if (confirmation !== expectedConfirmation) {
    // The expected phrase contains only command, declared environment and the
    // non-secret target fingerprint; the supplied value is never echoed.
    throw new CliInvocationError(`CLI_CONFIRMATION_MISMATCH:expected=${expectedConfirmation}`);
  }
  if (target.environment === 'production' && !allowProduction) {
    throw new CliInvocationError('CLI_PRODUCTION_REQUIRES_ALLOW_FLAG');
  }

  return {
    command: input.command,
    target,
    apply: true,
    remove,
    reason,
    operatorEmail,
    confirmation,
    expectedConfirmation,
  };
}

function assertKnownFlags(argv: readonly string[], additionalFlags: readonly string[], confirmationFlag: string): void {
  const known = new Set<string>([
    ...baseFlags,
    confirmationFlag,
    ...additionalFlags.map((flag) => flag.replace(/^--/u, '')),
  ]);
  const booleanFlags = new Set<string>(['apply', 'remove', 'allow-production', 'help']);
  const seen = new Set<string>();
  for (const argument of argv) {
    if (!argument.startsWith('--')) continue;
    const separator = argument.indexOf('=');
    const name = argument.slice(2, separator < 0 ? undefined : separator);
    if (!known.has(name)) throw new CliInvocationError(`CLI_UNKNOWN_FLAG:--${name.slice(0, 48)}`);
    if (seen.has(name)) throw new CliInvocationError('CLI_DUPLICATE_FLAG');
    seen.add(name);
    if (separator >= 0 && booleanFlags.has(name)) {
      throw new CliInvocationError('CLI_BOOLEAN_FLAG_HAS_VALUE');
    }
  }
}
