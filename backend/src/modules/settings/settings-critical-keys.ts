import { settingKeys } from './setting-keys';

/**
 * W3.25 (`BA-settings-02`): the keys whose staleness changes what the
 * application **enforces**, not just what it displays.
 *
 * The shared settings listing is reused across requests for a few seconds (see
 * `settings-snapshot.ts`), and that is fine for branding, e-mail templates or a
 * ticket prefix. It is not fine for the policy that decides whether an admin may
 * write, which login provider is authoritative, whether a login needs a CAPTCHA,
 * or whether the installation is still open. If instance A switches read-only
 * mode on, instance B must not answer "allowed" from a five-second-old map —
 * "stari policy allow" is exactly what the audit forbids.
 *
 * These keys are therefore read **fresh, once per request**: one `findMany` for
 * the whole set, shared by every loader in that request. The realtime bridge
 * below shortens the window for everything else; these do not depend on it.
 *
 * What is *not* here matters as much: `private.install.completedAt` is read by a
 * global setup guard on **every** request, and it is a one-way latch. A stale
 * value can only be "not completed yet", which fails closed (503 while the other
 * instance finishes installing); there is no stale value that opens anything. So
 * it stays on the ordinary TTL - putting it here cost one extra query on every
 * request in the application (`perf_query_budget 3.04` against a `2.1` gate) for
 * a guarantee that the latch cannot use.
 *
 * W3.90 (`BA-settings-11`): the policy now lives on the definition as
 * `freshRead: true`, next to the key it describes - the same place the realtime
 * policy lives. This list stays as a flat `Set` for the read path (importing the
 * whole registry here would close an import cycle through
 * `security-session-settings.ts`), and `settings-propagation.spec.ts` fails if the
 * two sets ever differ. Drift is therefore a red test instead of a stale policy.
 */
export const securityCriticalSettingKeys: readonly string[] = [
  settingKeys.privateReadOnlyModeEnabled,
  settingKeys.privateReadOnlyModeModulesCsv,
  settingKeys.privateReadOnlyModeActiveModulesCsv,
  settingKeys.privateReadOnlyModeBypassRolesCsv,
  settingKeys.privateAuthMode,
  settingKeys.privateSecurityCaptchaProvider,
  settingKeys.privateSecurityCaptchaSecretKey,
];

const criticalKeySet = new Set(securityCriticalSettingKeys);

export function isSecurityCriticalSetting(key: string): boolean {
  return criticalKeySet.has(key);
}
