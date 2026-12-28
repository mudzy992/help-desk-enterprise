import { authorizationRoleKeys } from '../authorization/authorization.constants';

/**
 * W2.48 (`BA-security-04`) — the purpose is server-owned.
 *
 * **Zašto.** `POST /security/identity/passkey/start` i `…/verify` primali su proizvoljan trimovan
 * string do 64 znaka i pod tim ključem ostavljali marker u Redis-u. Marker je bio vezan za
 * (session, purpose), pa ga je svaka sesija mogla unaprijed mintovati za bilo koju internu namjenu —
 * uključujući privilegovane (`bulk-password-reset`, `rate-limits-change`) koje akter tada nije smio
 * izvršiti. Consumer guard je sprječavao neposredan bypass, ali capability nije bio izdat nakon
 * autorizacije: dovoljna je bila promjena role ili novi consumer da unaprijed mintovan marker
 * postane važeći dokaz identiteta.
 *
 * **Sada.** Namjena mora biti iz ovog registra (zatvorena lista), a `start`/`verify` provjeravaju
 * **roles koje sama akcija traži** prije nego što challenge ili marker uopšte nastanu. Marker se
 * i dalje ključa po namjeri, ali ključ više ne bira klijent — bira ga server iz registra.
 *
 * Names must stay identical to `frontend/src/services/security-api.ts` (`identityStepUpPurpose`);
 * `step-up-purposes.contract.spec.ts` reads that file so a rename on either side fails a test
 * instead of a click path.
 */
export const stepUpPurposes = {
  /** Generic identity confirmation (privacy self-service, account dialogs). Any signed-in subject. */
  identity: 'identity-confirmation',
  /** W2.23 bulk password reset — the endpoint is SUPER_ADMIN only, so the marker is too. */
  bulkPasswordReset: 'bulk-password-reset',
  /** Login rate-limit retuning — SUPER_ADMIN only, like the endpoint that consumes it. */
  rateLimitsChange: 'rate-limits-change',
  /**
   * W3.31 (`BA-config-versioning-07`): downloading a config package. The archive
   * carries the installation's private settings, so possession of `settings.write`
   * is not enough - the caller proves who they are first.
   */
  configExport: 'config-export',
  /**
   * W3.65 (`BA-config-versioning-13`): importing a package that carries no signature
   * this installation can verify. The import is allowed to happen - an installation
   * without a key ring has no other route - but the person who asserts "this file comes
   * from a trusted source" has to prove they are the person they claim to be.
   */
  configImport: 'config-import',
  /** W9.18: initiate one narrowly scoped, reasoned export request. */
  supportBundleRequest: 'support-bundle-export-request',
  /** W9.18: a distinct local SuperAdmin approves the exact requested sections. */
  supportBundleApproval: 'support-bundle-export-approval',
  /** W9.18: the requester re-confirms identity immediately before one-time download. */
  supportBundleDownload: 'support-bundle-export-download',
} as const;

export type StepUpPurpose = (typeof stepUpPurposes)[keyof typeof stepUpPurposes];

export type StepUpPurposePolicy = {
  /**
   * Roles the consuming action requires. Empty means "any authenticated subject", which is the
   * case only for the generic identity confirmation.
   */
  readonly requiredRoleKeys: readonly string[];
  /** Some consumers additionally require a local, installation SuperAdmin. */
  readonly requiresLocalSuperAdmin?: boolean;
  /** Why this purpose exists — quoted by the implementation doc and the audit closeout. */
  readonly description: string;
};

export const stepUpPurposePolicy: Readonly<Record<StepUpPurpose, StepUpPurposePolicy>> = Object.freeze({
  [stepUpPurposes.identity]: {
    requiredRoleKeys: [],
    description: 'identity confirmation for privacy self-service and account dialogs',
  },
  [stepUpPurposes.bulkPasswordReset]: {
    requiredRoleKeys: [authorizationRoleKeys.superAdmin],
    description: 'bulk temporary-password reset (SUPER_ADMIN endpoint)',
  },
  [stepUpPurposes.rateLimitsChange]: {
    requiredRoleKeys: [authorizationRoleKeys.superAdmin],
    description: 'login rate-limit retuning (SUPER_ADMIN endpoint)',
  },
  [stepUpPurposes.configImport]: {
    // `settings.write` holders may import; the proof is about *who* is accepting an
    // unverifiable file, not about a narrower role.
    requiredRoleKeys: [],
    description: 'config package import without a verifiable signature (identity proof of the accepter)',
  },
  [stepUpPurposes.configExport]: {
    // Any holder of `settings.write` may export the environment-neutral package;
    // the *environment-bound* variant is refused by the endpoint unless the caller
    // is a local SUPER_ADMIN (`requireLocalSuperAdmin`), which is stricter than a
    // role list here and cannot be satisfied by a scoped assignment.
    requiredRoleKeys: [],
    description: 'config package export (identity proof before private values leave)',
  },
  [stepUpPurposes.supportBundleRequest]: {
    requiredRoleKeys: [authorizationRoleKeys.superAdmin],
    requiresLocalSuperAdmin: true,
    description: 'request a time-limited, reasoned support-bundle export',
  },
  [stepUpPurposes.supportBundleApproval]: {
    requiredRoleKeys: [authorizationRoleKeys.superAdmin],
    requiresLocalSuperAdmin: true,
    description: 'four-eyes approval of the exact support-bundle export scope',
  },
  [stepUpPurposes.supportBundleDownload]: {
    requiredRoleKeys: [authorizationRoleKeys.superAdmin],
    requiresLocalSuperAdmin: true,
    description: 'one-time download after approval of a support-bundle export',
  },
});

export const stepUpPurposesList: readonly StepUpPurpose[] = Object.freeze(
  Object.values(stepUpPurposes),
);

export function isStepUpPurpose(value: string): value is StepUpPurpose {
  return (stepUpPurposesList as readonly string[]).includes(value);
}

/** A subject may use a purpose when it holds every role the consuming action requires. */
export function stepUpPurposeAllowedForRoles(
  purpose: StepUpPurpose,
  roleKeys: readonly string[],
): boolean {
  return stepUpPurposePolicy[purpose].requiredRoleKeys.every((roleKey) => roleKeys.includes(roleKey));
}
