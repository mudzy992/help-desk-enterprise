/**
 * W3.24 (`BA-settings-01`): the audit asked for a decrypt signal that an
 * operator can see. A counter is enough because the interesting number is zero:
 * a non-zero `failures` means a row was written with a key this process does not
 * have (a rotation that was never backfilled, or a wrong key in the environment),
 * and every such read has already failed loudly for the caller.
 *
 * Process-local on purpose - no new dependency, no scrape contract change; the
 * rotation CLI (`secrets.js status`) is the durable, cross-instance view.
 */
type SettingsSecretCounters = {
  decrypts: number;
  failures: number;
};

const counters: SettingsSecretCounters = { decrypts: 0, failures: 0 };

export function recordSettingsSecretDecrypt(outcome: 'ok' | 'failed'): void {
  if (outcome === 'ok') counters.decrypts += 1;
  else counters.failures += 1;
}

export function readSettingsSecretMetrics(): Readonly<SettingsSecretCounters> {
  return { ...counters };
}

export function resetSettingsSecretMetricsForTests(): void {
  counters.decrypts = 0;
  counters.failures = 0;
}
