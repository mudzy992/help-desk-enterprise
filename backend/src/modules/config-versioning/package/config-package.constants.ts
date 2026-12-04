/**
 * Paket 2.9 (K4): portable configuration package between environments
 * (staging → production). See docs/plans/modules/2.9-dodatne-nadogradnje.md §5.
 */
export const configPackageFormat = 'helpdesk-config-package';
/**
 * W3.65 (`BA-config-versioning-13`): version 2 carries `packageId` (the anti-replay
 * identity of the content) and `signatureKeyId` (which key signed it, so a rotation
 * does not turn every old package into "signed by someone we cannot name").
 *
 * Both fields are inside the checksum, so a v2 package cannot be downgraded to v1 by
 * stripping them: the checksum is computed over the header that the file declares.
 * v1 packages stay importable — see `configPackageSupportedFormatVersions`.
 */
export const configPackageFormatVersion = 2;
/** Formats this build still reads. v1 is "signed by an unnamed key still in the ring". */
export const configPackageSupportedFormatVersions: readonly number[] = [1, 2];
/** First format that carries `packageId` + `signatureKeyId`. */
export const configPackageIdentityFormatVersion = 2;
/** Upload hard limit for `POST /config-versions/import`. */
export const configPackageMaxBytes = 5 * 1024 * 1024;

/**
 * W3.65: structural ceilings walked **before** the package is parsed.
 *
 * The upload cap bounds bytes, not work: 5 MB of `[[[[…` or ten thousand tiny rows
 * still produced a full validation list, a resolution plan and an audit row. These
 * limits are deliberately far above what a real installation exports (the largest
 * known package is ~200 KB with a few hundred references) and they fail the file
 * instead of truncating it.
 */
export const configPackageStructureLimits = {
  /** Nesting depth of the JSON document (format → content → scope → arrays → rows). */
  maxDepth: 24,
  /** Total number of objects/arrays/scalars in the document. */
  maxNodes: 200_000,
  /** Longest array in the document. */
  maxArrayLength: 20_000,
  /** Longest string in the document (template bodies are the long ones). */
  maxStringLength: 65_536,
} as const;

/**
 * W3.65: the import ledger key for packages that predate `packageId`.
 *
 * A v1 file has no identity of its own, so the checksum is the only stable name for
 * "these exact bytes". Re-importing the same v1 file is refused; importing a v1 file
 * that differs by one byte is not a replay and is judged on its own.
 */
export const configPackageChecksumLedgerPrefix = 'checksum:';

/**
 * Settings that describe *this* installation rather than how the help desk
 * works: identity provider, mail transport and mailbox, install markers,
 * integration endpoints, the edge extension pairing, operational switches
 * (maintenance, read-only) and ops alert channels. They are exported only when
 * the operator ticks "include environment-bound settings", and imported only
 * when the importer confirms it again. Secrets are never exported.
 */
export const environmentBoundSettingPrefixes: readonly string[] = [
  'private.auth.',
  'private.smtp.',
  'private.inbound.',
  'private.install.',
  'private.integrations.',
  'private.edgeExtension.',
  'private.ops.',
  'private.readOnlyMode.',
  'private.statusPage.',
  'private.configVersioning.',
  'public.maintenance.',
  // Paket 3.2: ids / DNs that only exist in one environment (exact keys).
  'private.assets.directorySync.baseDn',
  'private.assets.directorySync.defaultOrganizationalUnitId',
  'private.assets.transfer.defaultSignatoryUserId',
];

export function isEnvironmentBoundSetting(key: string): boolean {
  return environmentBoundSettingPrefixes.some((prefix) => key.startsWith(prefix));
}

export const configPackageReferenceKinds = [
  'organizationalUnit',
  'group',
  'service',
  'serviceCategory',
  'policyPack',
  'formVersion',
  'responseTemplate',
  'playbook',
  'knowledgeArticle',
  'slaProfile',
  'calendar',
] as const;

export type ConfigPackageReferenceKind = (typeof configPackageReferenceKinds)[number];

/** Kinds an administrator may map by hand to an existing local entity. */
export const mappableReferenceKinds: readonly ConfigPackageReferenceKind[] = [
  'organizationalUnit',
  'group',
  'service',
  'serviceCategory',
  'policyPack',
];
