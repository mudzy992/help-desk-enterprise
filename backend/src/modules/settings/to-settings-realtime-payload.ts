import { definitionBroadcasts, definitionInvalidatesSession } from './settings-propagation';
import type { SettingDefinition } from './settings.types';
import type { SettingsUpdatedRealtimePayload } from './settings-realtime.types';

/**
 * W3.90 (`BA-settings-11`): whether a change is broadcast, and whether it also
 * invalidates sessions, is read from the **definition** - not from a prefix
 * allowlist that had to be kept in step with it by hand. See
 * `settings-propagation.ts`.
 */
export function toSettingsRealtimePayload(
  definition: SettingDefinition,
  requestId?: string | null,
): SettingsUpdatedRealtimePayload | null {
  if (!definitionBroadcasts(definition)) {
    return null;
  }
  return {
    key: definition.key,
    visibility: definition.visibility,
    occurredAt: new Date().toISOString(),
    invalidatesSession: definitionInvalidatesSession(definition),
    // W3.57: the same id the change-log row of this write carries.
    requestId: requestId ?? null,
  };
}

/**
 * Kept as a named question because the bridge asks it while deciding what to
 * publish; the answer is the definition's own policy.
 */
export function shouldBroadcastSetting(definition: SettingDefinition): boolean {
  return definitionBroadcasts(definition);
}
