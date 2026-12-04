import type { TicketPriority } from '../../../generated/prisma/enums';
import type { JsonValue } from '../../change-log/change-log.types';
import type { SettingValue } from '../../settings/settings.types';
import type { ConfigPackageImportBlocker } from './config-package-import-policy';
import type { ConfigPackageReferenceKind } from './config-package.constants';

/**
 * Environment-neutral configuration: every reference is a natural key
 * (group `key`, service and category `slug`, OU `ouPath`, SLA calendar and
 * profile `key`, policy pack `key`, template/playbook `name`), never a cuid.
 */
export type PortableConfig = {
  readonly scopes: readonly string[];
  readonly settings: Readonly<Record<string, SettingValue>>;
  readonly routing: {
    readonly rules: readonly {
      readonly originUnit: string;
      readonly service: string;
      readonly group: string;
    }[];
  };
  readonly sla: {
    readonly calendars: readonly {
      readonly key: string;
      readonly name: string;
      readonly timezone: string;
      readonly weeklyHours: JsonValue;
      readonly isActive: boolean;
      readonly holidays: readonly { readonly date: string; readonly name: string }[];
    }[];
    readonly profiles: readonly {
      readonly key: string;
      readonly name: string;
      readonly description: string | null;
      readonly calendar: string;
      readonly isActive: boolean;
    }[];
    readonly rules: readonly {
      readonly profile: string;
      readonly priority: TicketPriority;
      readonly responseMinutes: number;
      readonly resolutionMinutes: number;
      readonly evaluationOrder: number;
      readonly organizationalUnit: string | null;
      readonly service: string | null;
    }[];
    readonly escalations: readonly {
      readonly profile: string;
      readonly triggerOffsetMinutes: number;
      readonly targetGroup: string | null;
      /** Paket 2.9 (K3): omitted unless true. */
      readonly targetOnCall?: boolean;
    }[];
    readonly priorityMatrix: readonly {
      readonly impact: string;
      readonly urgency: string;
      readonly priority: TicketPriority;
    }[];
  };
  readonly catalog: {
    readonly services: readonly {
      readonly slug: string;
      readonly name: string;
      readonly category: string;
      readonly lifecycle: string;
      readonly availability: string;
      readonly classification: string;
      readonly requiresApproval: boolean;
      readonly isConfidentialDefault: boolean;
      readonly autoAssignStrategy: string;
      readonly slaProfile: string | null;
      readonly policyPack: string | null;
    }[];
  };
  readonly forms: {
    readonly versions: readonly {
      readonly service: string;
      readonly version: number;
      readonly schema: JsonValue;
      readonly status: string;
    }[];
  };
  readonly templates: {
    readonly responseTemplates: readonly {
      readonly name: string;
      readonly bodyBs: string;
      readonly bodyEn: string | null;
      readonly kind: string;
      readonly tags: readonly string[];
      readonly isActive: boolean;
      readonly deletedAt: string | null;
      readonly scope?: {
        readonly services: readonly string[];
        readonly categories: readonly string[];
        readonly groups: readonly string[];
      };
    }[];
    readonly playbooks: readonly {
      readonly name: string;
      readonly description: string | null;
      readonly isActive: boolean;
      readonly deletedAt: string | null;
      /** Source revision; resolution uses the target's current revision. */
      readonly version?: number;
      readonly scope?: {
        readonly services: readonly string[];
        readonly categories: readonly string[];
      };
      readonly steps?: readonly {
        readonly stepKey: string;
        readonly position: number;
        readonly title: string;
        readonly instructions: string | null;
        readonly required: boolean;
        readonly knowledgeArticle: string | null;
        readonly responseTemplate: string | null;
      }[];
    }[];
  } | null;
};

export type ConfigPackageHeader = {
  readonly format: string;
  readonly formatVersion: number;
  readonly appVersion: string;
  readonly sourceEnvironment: string;
  readonly sourceVersion: number;
  readonly exportedAt: string;
  readonly includesEnvironmentBound: boolean;
  /**
   * W3.65 (`BA-config-versioning-13`), format 2+: the identity of this content. The
   * import ledger is keyed by it, so the same package cannot be applied twice — not
   * even under a different file name or after a re-export of the same version.
   */
  readonly packageId?: string;
  /**
   * W3.65, format 2+: id of the key in the trusted ring that produced `signature`.
   * Null means "unsigned", and on a v1 package it means "signed by an unnamed key",
   * which the verifier resolves by trying every trusted key.
   */
  readonly signatureKeyId?: string | null;
};

export type ConfigPackage = ConfigPackageHeader & {
  readonly content: PortableConfig;
  /** SHA-256 (hex) of the canonical JSON of header + content. */
  readonly checksum: string;
  /** HMAC-SHA256 (hex) of the checksum with the active key of the ring, or null. */
  readonly signature: string | null;
};

/** Natural key ↔ local id for one environment. */
export type ConfigReferenceIndex = {
  readonly organizationalUnits: readonly { readonly id: string; readonly key: string }[];
  readonly groups: readonly { readonly id: string; readonly key: string }[];
  readonly services: readonly { readonly id: string; readonly key: string }[];
  readonly serviceCategories: readonly { readonly id: string; readonly key: string }[];
  readonly policyPacks: readonly { readonly id: string; readonly key: string }[];
  readonly calendars: readonly { readonly id: string; readonly key: string }[];
  readonly slaProfiles: readonly { readonly id: string; readonly key: string }[];
  readonly responseTemplates: readonly { readonly id: string; readonly key: string }[];
  readonly playbooks: readonly { readonly id: string; readonly key: string }[];
  readonly knowledgeArticles: readonly { readonly id: string; readonly key: string }[];
  /** Key is `<service slug>@<version>`. */
  readonly formVersions: readonly { readonly id: string; readonly key: string }[];
};

export type ConfigPackageMappings = Partial<
  Record<ConfigPackageReferenceKind, Readonly<Record<string, string>>>
>;

export type ConfigPackageResolutionStatus = 'resolved' | 'mapped' | 'missing' | 'ambiguous';

export type ConfigPackageResolutionItem = {
  readonly kind: ConfigPackageReferenceKind;
  readonly key: string;
  readonly status: ConfigPackageResolutionStatus;
  readonly localId: string | null;
  /** Missing references in routing/SLA/catalog block the import; skipped rows do not. */
  readonly blocking: boolean;
  readonly usedBy: readonly string[];
};

/**
 * W3.65: `unknown_key` is its own answer. "This installation trusts no key that could
 * have produced this signature" is an operational state (add the key, or re-export
 * from the source), not the same thing as "the bytes were tampered with".
 */
export type ConfigPackageSignatureState = 'valid' | 'invalid' | 'unsigned' | 'no_key' | 'unknown_key';

/** W3.65: one row of the anti-replay ledger, as the preview reports it. */
export type ConfigPackageReplayState = {
  readonly alreadyImported: boolean;
  /** ISO timestamp of the import that consumed this package, when it did. */
  readonly importedAt: string | null;
  readonly importedByUserId: string | null;
};

/** W3.65: the import policy this installation applies, echoed to the screen. */
export type ConfigPackageImportPolicy = {
  /** Names allowed in `sourceEnvironment`; empty means "any source". */
  readonly allowedSourceEnvironments: readonly string[];
  /** 0 means "no age limit". */
  readonly maxAgeDays: number;
  /** False when the ring is empty — the only case where an unsigned import is possible. */
  readonly signingKeysConfigured: boolean;
  /** True when a package without a verifiable signature is refused outright. */
  readonly signedPackageRequired: boolean;
  /** ISO instant after which this package is too old, or null when there is no limit. */
  readonly expiresAt: string | null;
};

export type ConfigPackageImportReport = {
  readonly header: ConfigPackageHeader;
  /**
   * Target entities offered for manual mapping, only for mappable kinds that
   * have unresolved (blocking or mapped) references in this package.
   */
  readonly candidates: Partial<
    Record<ConfigPackageReferenceKind, readonly { readonly id: string; readonly key: string }[]>
  >;
  readonly checksum: string;
  readonly checksumValid: boolean;
  readonly signature: ConfigPackageSignatureState;
  /** W3.65: which trusted key verified it (or which unknown key claimed it). */
  readonly signatureKeyId: string | null;
  /** W3.65: the anti-replay identity of the package (null for a v1 file). */
  readonly packageId: string | null;
  readonly replay: ConfigPackageReplayState;
  readonly policy: ConfigPackageImportPolicy;
  readonly items: readonly ConfigPackageResolutionItem[];
  readonly settings: {
    readonly applied: readonly string[];
    readonly skippedEnvironmentBound: readonly string[];
    readonly skippedUnknown: readonly string[];
  };
  readonly created: {
    readonly calendars: readonly string[];
    readonly slaProfiles: readonly string[];
  };
  readonly skipped: {
    readonly services: readonly string[];
    readonly formVersions: readonly string[];
    readonly responseTemplates: readonly string[];
    readonly playbooks: readonly string[];
  };
  readonly blockingCount: number;
  readonly canImport: boolean;
  /** W3.65: every reason the import was refused, in the order it is answered. */
  readonly blockers: readonly ConfigPackageImportBlocker[];
};
