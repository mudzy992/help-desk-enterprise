/**
 * W3.66 (`BA-config-versioning-14`): per-field budgets, not one global ceiling.
 *
 * W3.65 added a structural walk that bounds the *document*: depth 24, 200 000 nodes,
 * 20 000 per array, 65 536 per string. That removed the "5 MB of `[[[[`" class of
 * attack, but it said nothing about the fields a package is actually made of. A
 * package could still carry 19 000 routing rules, 20 000 form versions, a 60 KB
 * template body or a form schema nested fifteen levels deep — each one inside the
 * global ceiling, each one a real cost in the resolution plan, the validation list
 * and the audit row that copies `created`/`skipped` provenance.
 *
 * This table is the package's own contract: what a package may carry **per field**.
 * The numbers are set well above a real installation (the largest known package is
 * ~200 KB with a few hundred references) and every violation is refused with the path
 * of the offending field, so the operator can see which item is out of budget instead
 * of reading "invalid package".
 */
export const configPackageBudgets = Object.freeze({
  /** `content.scopes` — snapshot areas; the registry declares six. */
  scopes: 32,
  /** One entry per setting key; the registry declares ~530. */
  settingsEntries: 2_000,
  routingRules: 5_000,
  slaCalendars: 500,
  /** Public holidays per calendar: ten years of Bosnian holidays is ~150. */
  slaHolidaysPerCalendar: 500,
  slaProfiles: 500,
  slaRules: 5_000,
  slaEscalations: 2_000,
  /** impact × urgency: 4 × 4 today, with room for a fifth level on both axes. */
  slaPriorityMatrix: 25,
  catalogServices: 5_000,
  formVersions: 5_000,
  responseTemplates: 2_000,
  playbooks: 2_000,
  /** Natural keys a template or playbook may be scoped to, per kind. */
  scopeReferences: 500,
  /** Playbook steps; the domain refuses more than 50 too. */
  playbookSteps: 50,
  /** Response-template tags (unchanged from the pre-W3.65 parser). */
  templateTags: 10,
  templateTagLength: 40,

  /** Titles, names, slugs, kinds, statuses, timezone-free labels. */
  nameLength: 200,
  timezoneLength: 64,
  /** Natural keys: group keys, OU paths, template/playbook names, article slugs. */
  referenceLength: 400,
  descriptionLength: 2_000,
  /** Response-template body and playbook instructions. */
  templateBodyLength: 20_000,
  settingKeyLength: 200,
  /** A setting value is a primitive; the longest real one is an export-format list. */
  settingStringLength: 4_000,
  holidayNameLength: 200,
  holidayDateLength: 32,
  stepKeyLength: 64,

  /** `sla.calendars[].weeklyHours`: object → day array → interval object → "HH:MM". */
  weeklyHoursDepth: 3,
  weeklyHoursNodes: 200,
  weeklyHoursStringLength: 16,

  /** `forms.versions[].schema`: field lists, at most a few hundred fields. */
  formSchemaDepth: 12,
  formSchemaNodes: 2_000,
  formSchemaStringLength: 8_192,
  formSchemaKeysPerObject: 100,
});

export type ConfigPackageBudgetTable = typeof configPackageBudgets;

/** A budget for one embedded JSON value: how deep, how many nodes, how long a string. */
export type ConfigPackageJsonBudget = {
  readonly maxDepth: number;
  readonly maxNodes: number;
  readonly maxStringLength: number;
  /** Optional ceiling on the keys of a single object. */
  readonly maxKeysPerObject?: number;
};

/** The reason a value is over budget, or null when it fits. */
export function readConfigPackageBudgetViolation(value: unknown, budget: ConfigPackageJsonBudget): string | null {
  let nodes = 0;
  let violation: string | null = null;

  const walk = (node: unknown, depth: number): void => {
    if (violation !== null) return;
    nodes += 1;
    if (depth > budget.maxDepth) {
      violation = `deeper than ${budget.maxDepth} levels`;
      return;
    }
    if (nodes > budget.maxNodes) {
      violation = `more than ${budget.maxNodes} values`;
      return;
    }
    if (typeof node === 'string') {
      if (node.length > budget.maxStringLength) {
        violation = `a string longer than ${budget.maxStringLength} characters`;
      }
      return;
    }
    if (node === null || typeof node !== 'object') return;
    if (Array.isArray(node)) {
      node.forEach((item) => walk(item, depth + 1));
      return;
    }
    const entries = Object.entries(node as Record<string, unknown>);
    if (budget.maxKeysPerObject !== undefined && entries.length > budget.maxKeysPerObject) {
      violation = `an object with more than ${budget.maxKeysPerObject} keys`;
      return;
    }
    for (const [, item] of entries) walk(item, depth + 1);
  };

  walk(value, 0);
  return violation;
}

/**
 * The setting-key shape this installation can apply: `public.*` / `private.*`, dot
 * separated, no whitespace. A key outside it is not a setting any build could know, and
 * it would otherwise be carried into the audit row as provenance. Segments allow `_` and
 * `-` on purpose: no key in this build uses them, and a package exported by a newer
 * version must not be refused for introducing one.
 */
export const configPackageSettingKeyPattern = /^(?:private|public)\.[A-Za-z0-9_-]+(?:\.[A-Za-z0-9_-]+)*$/u;

/** A setting value must be a primitive of the type the registry can store. */
export function isConfigPackageSettingValue(value: unknown): value is string | number | boolean {
  return (
    typeof value === 'string' || typeof value === 'boolean' || (typeof value === 'number' && Number.isFinite(value))
  );
}
