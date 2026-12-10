import type { SettingDefinition } from '../settings.types';

/**
 * W3.55 (`BA-settings-04`): marker for a definition the install workflow owns.
 *
 * Spread instead of repeating `writePolicy: 'workflow'` on ten definitions: the
 * intent ("this is workflow bookkeeping, not configuration") is the same for all
 * of them and the registry listing derives the screen's `readOnly` flag from it,
 * so there is exactly one source of truth for both the UI hint and the API rule.
 */
export const workflowOnly = { writePolicy: 'workflow' } as const satisfies Partial<SettingDefinition>;
