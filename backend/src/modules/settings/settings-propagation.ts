import type { SettingDefinition, SettingPropagation } from './settings.types';

/**
 * W3.90 (`BA-settings-11`): one place that answers "what happens to other
 * processes when this setting changes".
 *
 * The answer used to be a **prefix allowlist** in
 * `to-settings-realtime-payload.ts`:
 *
 * ```ts
 * key.startsWith('public.') ||
 *   key.startsWith('private.notifications.') ||
 *   ... ||
 *   key === settingKeys.privateAuthJwtSigningSecret
 * ```
 *
 * That list was a second, hand-maintained catalogue of the registry. Adding a
 * definition was a compile-time-safe edit; adding it to the list was a habit. A
 * new `private.notifications.*` key therefore compiled, started, saved and stayed
 * silent - the socket kept the old value and nothing failed anywhere. With 532
 * definitions the chance that every future author remembers is zero.
 *
 * Now the policy is a property of the definition (`propagation`), and
 * `assertSettingMetadata` refuses to build the registry when a key that is
 * watched live declares nothing. This module only resolves the declaration.
 */
export const settingPropagations: readonly SettingPropagation[] = [
  'broadcast',
  'session',
  'silent',
];

export function isSettingPropagation(value: unknown): value is SettingPropagation {
  return (
    typeof value === 'string' &&
    (settingPropagations as readonly string[]).includes(value)
  );
}

/**
 * The effective policy: the declaration, otherwise the visibility default.
 *
 * `public` means "served to clients that are not logged in" - the maintenance
 * banner, the branding, the i18n bundle. Those are exactly the values a visitor
 * keeps looking at, so a change must reach them; no definition has to repeat that.
 * Everything else is silent unless it says otherwise: broadcasting 532 keys would
 * wake every socket for a ticket-prefix change.
 */
export function definitionPropagation(
  definition: Pick<SettingDefinition, 'propagation' | 'visibility'>,
): SettingPropagation {
  if (definition.propagation !== undefined) {
    return definition.propagation;
  }
  return definition.visibility === 'public' ? 'broadcast' : 'silent';
}

export function definitionBroadcasts(
  definition: Pick<SettingDefinition, 'propagation' | 'visibility'>,
): boolean {
  return definitionPropagation(definition) !== 'silent';
}

/**
 * A token minted under the old auth mode or signing secret is not stale, it is
 * invalid: the client has to re-authenticate instead of retrying with a value the
 * server will now reject.
 */
export function definitionInvalidatesSession(
  definition: Pick<SettingDefinition, 'propagation' | 'visibility'>,
): boolean {
  return definitionPropagation(definition) === 'session';
}

/**
 * Where a missing declaration is a **bug**, not a default. These are the families
 * the old allowlist covered, plus the keys whose staleness changes an enforcement
 * decision; a new key in one of them must state its policy or the registry build
 * fails, naming the key.
 *
 * The list decides only *where a declaration is mandatory*. What actually happens
 * is read from the definition, so the two can never disagree.
 */
const propagationRequiredPrefixes: readonly string[] = [
  'private.notifications.',
  'private.edgeExtension.',
  'private.addons.',
  'private.readOnlyMode.',
];

const propagationRequiredKeys: readonly string[] = [
  'private.auth.mode',
  'private.auth.jwtSigningSecret',
  'private.install.completedAt',
];

export function propagationRequiresDeclaration(key: string): boolean {
  return (
    propagationRequiredPrefixes.some((prefix) => key.startsWith(prefix)) ||
    propagationRequiredKeys.includes(key)
  );
}
