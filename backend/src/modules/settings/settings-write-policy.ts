import { createReadOnlySettingError } from './settings.error';
import type {
  SettingDefinition,
  SettingsWriteSource,
} from './settings.types';

/**
 * W3.55 (`BA-settings-04`): `readOnly` used to be a hint the screen painted on a
 * row; the API happily wrote the key anyway. Ten install-owned keys (package,
 * blueprint, policy pack, SLA review, the step markers and the checklist
 * dismissal) describe what the wizard *did* — a direct `PUT` could make the
 * product claim a package was chosen, a step answered or a checklist dismissed
 * that never happened, and readiness/the checklist would render that claim.
 *
 * The policy is now enforced at the single choke point every settings write goes
 * through (`persistSettingValues`), before the transaction opens:
 *
 * - `registry` (default): ordinary `settings.write` path.
 * - `workflow`: only the owning workflow, which passes an explicit `source`
 *   (`install` or `system`). The registry controller never does, so an API
 *   request is refused with `SETTING_READ_ONLY` (403) and **nothing** is written —
 *   including the rest of a batch.
 */
export function resolveSettingWritePolicy(definition: SettingDefinition) {
  return definition.writePolicy ?? 'registry';
}

export function isWorkflowOwned(definition: SettingDefinition): boolean {
  return resolveSettingWritePolicy(definition) === 'workflow';
}

/**
 * Called once per batch, before the first row is touched: a batch is one
 * all-or-nothing change, so a mixed batch is refused as a whole instead of
 * writing the editable keys and failing on the install-owned one.
 */
export function assertSettingsWritableBy(
  definitions: readonly SettingDefinition[],
  source: SettingsWriteSource,
): void {
  if (source !== 'admin') return;
  const blocked = definitions.filter(isWorkflowOwned);
  if (blocked.length === 0) return;
  throw createReadOnlySettingError(blocked.map((definition) => definition.key));
}

/** Keys a settings pack may not carry, because they are not configuration. */
export function workflowOwnedKeys(
  definitions: readonly SettingDefinition[],
): readonly string[] {
  return definitions.filter(isWorkflowOwned).map((definition) => definition.key);
}
