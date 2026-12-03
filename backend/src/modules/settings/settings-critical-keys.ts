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
 */
export const securityCriticalSettingKeys: readonly string[] = [
  settingKeys.privateReadOnlyModeEnabled,
  settingKeys.privateReadOnlyModeModulesCsv,
  settingKeys.privateReadOnlyModeActiveModulesCsv,
  settingKeys.privateReadOnlyModeBypassRolesCsv,
  settingKeys.privateAuthMode,
  settingKeys.privateInstallCompletedAt,
  settingKeys.privateSecurityCaptchaProvider,
  settingKeys.privateSecurityCaptchaSecretKey,
];

const criticalKeySet = new Set(securityCriticalSettingKeys);

export function isSecurityCriticalSetting(key: string): boolean {
  return criticalKeySet.has(key);
}
