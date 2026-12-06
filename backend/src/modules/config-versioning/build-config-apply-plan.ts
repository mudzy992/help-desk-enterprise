import { readChangeLogPathTokens } from '../change-log/change-log-path';
import type { SettingsRegistry } from '../settings/settings.types';
import {
  configApplyContractOf,
  configApplyDomains,
  type ConfigApplyDomain,
} from './config-apply-contract';
import {
  configApplyDomainsForScopes,
  isConfigApplyDomainInScope,
} from './config-versioning-scopes';
import type { ConfigVersionRecord } from './to-config-version-response';
import type { ConfigSnapshot } from './config-versioning.types';
import { diffConfigSnapshots } from './diff-config-snapshots';
import { parseConfigSnapshot } from './parse-config-snapshot';
import { assertConfigSnapshotUnmodified } from './config-snapshot-integrity';
import { assertConfigSnapshotRetained } from './config-snapshot-redaction';
import { validateConfigSnapshot } from './validate-config-snapshot';
import type { ConfigVersioningConfiguration } from './config-versioning.types';

/**
 * W3.28 (`BA-config-versioning-05`): what an activation is going to do, told
 * before it does it.
 *
 * The apply phase is a mix of replace, upsert and skip (see
 * `config-apply-contract.ts`). Until now an operator could only find out which
 * one applied to their rows **after** the activation committed — and a replace
 * domain deletes whatever the snapshot does not name, which is not something to
 * learn afterwards. The plan is the same diff the UI already shows, projected per
 * domain onto the apply contract, plus the rows that will be **skipped** and the
 * validation issues that would block activation. It writes nothing.
 */
export type ConfigApplyPlanSkips = {
  readonly key: string;
  readonly reason: string;
};

export type ConfigApplyPlanDomain = {
  readonly domain: ConfigApplyDomain;
  /**
   * W3.29: false when the snapshot's scope and the configured scope do not include
   * this domain. An out-of-scope domain is never written, never deleted, and its
   * counts are zero by construction - the activation will not look at it.
   */
  readonly inScope: boolean;
  readonly mode: string;
  readonly parity: string;
  readonly added: number;
  readonly removed: number;
  readonly replaced: number;
  readonly skips: readonly ConfigApplyPlanSkips[];
  readonly summary: string;
};

export type ConfigApplyPlan = {
  readonly version: { readonly id: string; readonly version: number; readonly status: string };
  readonly domains: readonly ConfigApplyPlanDomain[];
  readonly totals: { readonly added: number; readonly removed: number; readonly replaced: number };
  /** Context the snapshot carries but the apply never writes. */
  readonly notApplied: readonly string[];
  readonly activationReady: boolean;
  /**
   * W3.30: true when issues exist but the installation allows a SUPER_ADMIN
   * break-glass activation with an explicit acknowledgment. `activationReady` stays
   * false - the plan never claims the version is clean when it is not.
   */
  readonly activationRequiresBreakGlass: boolean;
  readonly validationIssueCount: number;
  /** W3.29: the scope this activation will actually use (snapshot ∩ configuration). */
  readonly scopes: readonly string[];
  readonly parityPolicy: string;
};

const domainOfPath = (path: string): ConfigApplyDomain | null => {
  // W3.70 (`BA-clog-06`): change-log paths are JSON Pointers now, so the head is
  // the first pointer token (legacy dot rows still read the same way).
  const [head] = readChangeLogPathTokens(path);
  // `forms` belongs to the catalog phase and `catalog` is its own segment;
  // `references` (organizational units, groups) is context, never written.
  if (head === 'forms') return 'catalog';
  if (
    head === 'settings' ||
    head === 'routing' ||
    head === 'sla' ||
    head === 'catalog' ||
    head === 'templates'
  ) {
    return head;
  }
  return null;
};

export async function buildConfigApplyPlan(input: {
  readonly record: ConfigVersionRecord;
  readonly current: ConfigSnapshot;
  readonly registry: SettingsRegistry;
  readonly configuration: ConfigVersioningConfiguration;
  readonly scopes?: readonly string[];
}): Promise<ConfigApplyPlan> {
  // W3.68 (`BA-config-versioning-16`): an expired snapshot has no content left to apply.
  // Its empty collections would read as "remove everything", which is the one instruction
  // the retention policy must never produce.
  assertConfigSnapshotRetained(input.record);
  // W3.67 (`BA-config-versioning-15`): the plan is a promise about what activation
  // would apply, so it is computed from a snapshot that still matches its fingerprint.
  assertConfigSnapshotUnmodified(input.record);
  const target = parseConfigSnapshot(input.record.snapshot);
  const diff = diffConfigSnapshots(input.current, target);
  const counters = new Map<
    ConfigApplyDomain,
    { added: number; removed: number; replaced: number }
  >();
  for (const entry of diff.changes as readonly { readonly op: string; readonly path: string }[]) {
    const domain = domainOfPath(entry.path);
    if (domain === null) continue;
    const current = counters.get(domain) ?? { added: 0, removed: 0, replaced: 0 };
    if (entry.op === 'add') current.added += 1;
    else if (entry.op === 'remove') current.removed += 1;
    else current.replaced += 1;
    counters.set(domain, current);
  }

  const skips = settingsSkips(target, input.registry);
  const validationIssues = validateConfigSnapshot(
    target,
    input.registry,
    input.configuration,
  );

  const effectiveDomains: readonly ConfigApplyDomain[] =
    input.scopes === undefined
      ? configApplyDomains
      : configApplyDomainsForScopes(input.scopes);
  const domains = configApplyDomains.map((domain) => {
    const contract = configApplyContractOf(domain);
    const inScope = isConfigApplyDomainInScope(effectiveDomains, domain);
    const counts = inScope
      ? counters.get(domain) ?? { added: 0, removed: 0, replaced: 0 }
      : { added: 0, removed: 0, replaced: 0 };
    return {
      domain,
      inScope,
      mode: contract.mode,
      parity: contract.parity,
      ...counts,
      skips: domain === 'settings' && inScope ? skips : [],
      summary: contract.summary,
    };
  });

  return {
    version: {
      id: input.record.id,
      version: input.record.version,
      status: input.record.status,
    },
    domains,
    totals: domains.reduce(
      (totals, domain) => ({
        added: totals.added + domain.added,
        removed: totals.removed + domain.removed,
        replaced: totals.replaced + domain.replaced,
      }),
      { added: 0, removed: 0, replaced: 0 },
    ),
    notApplied: ['references'],
    scopes: input.scopes ?? [...new Set(target.scopes)],
    // W3.30 (`BA-config-versioning-03`): validation issues always mean "not ready".
    // `blockActivationOnError = false` no longer makes the plan green; it only opens
    // the break-glass path, and the plan says so instead of pretending.
    activationReady: validationIssues.length === 0,
    activationRequiresBreakGlass:
      validationIssues.length > 0 &&
      input.configuration.blockActivationOnError === false,
    validationIssueCount: validationIssues.length,
    parityPolicy:
      'Every activation reads its own writes back inside the transaction and refuses to promote a version whose live state differs (409 CONFIG_APPLY_PARITY_MISMATCH).',
  };
}

function settingsSkips(
  snapshot: ConfigSnapshot,
  registry: SettingsRegistry,
): readonly ConfigApplyPlanSkips[] {
  const skips: ConfigApplyPlanSkips[] = [];
  for (const key of Object.keys(snapshot.settings)) {
    const definition = registry.getDefinition(key);
    if (definition === undefined) {
      skips.push({ key, reason: 'unknown-setting' });
      continue;
    }
    if (definition.visibility === 'secret') {
      skips.push({ key, reason: 'secret' });
    }
  }
  return skips;
}

/**
 * The rows a snapshot can never carry are not "changes": they are the context the
 * apply resolves against. Kept as a named export so a spec can pin the list and a
 * reader does not have to infer it from an empty domain.
 */
export const configApplyNotAppliedSections = ['references'] as const satisfies readonly (
  keyof ConfigSnapshot
)[];
