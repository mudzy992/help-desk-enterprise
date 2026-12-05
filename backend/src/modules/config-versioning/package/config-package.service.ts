import { randomUUID } from 'node:crypto';
import { Inject, Injectable, UnauthorizedException } from '@nestjs/common';
import type { Prisma } from '../../../generated/prisma/client';
import { PrismaService } from '../../../common/prisma/prisma.service';
import type { JsonValue } from '../../change-log/change-log.types';
import { settingKeys } from '../../settings/setting-keys';
import { SettingsService } from '../../settings/settings.service';
import { SETTINGS_REGISTRY } from '../../settings/settings.registry-token';
import type { SettingsRegistry } from '../../settings/settings.types';
import { collectConfigSnapshot } from '../collect-config-snapshot';
import { createConfigVersionRow } from '../create-config-version-row';
import { requireConfigVersioningEnabled, requireConfigVersionRecord } from '../config-versioning-access';
import { ConfigVersioningConfigurationLoader } from '../config-versioning-configuration.loader';
import { configVersioningErrorCodes } from '../config-versioning.constants';
import { ConfigVersioningError } from '../config-versioning.error';
import { ConfigVersioningRepository } from '../config-versioning.repository';
import type { ConfigVersionResponse } from '../config-versioning.types';
import { readVerifiedConfigSnapshot } from '../config-snapshot-integrity';
import { assertConfigSnapshotRetained } from '../config-snapshot-redaction';
import { recordConfigVersionAudit } from '../record-config-version-audit';
import { toConfigVersionResponse } from '../to-config-version-response';
import { buildPortableConfig, PortableConfigBuildError } from './build-portable-config';
import {
  configPackageChecksumLedgerPrefix,
  configPackageFormat,
  configPackageFormatVersion,
  configPackageIdentityFormatVersion,
  mappableReferenceKinds,
  type ConfigPackageReferenceKind,
} from './config-package.constants';
import {
  computeConfigPackageChecksum,
  readConfigPackageSigningKeyRing,
  signConfigPackageChecksum,
  verifyConfigPackageSignatureWithRing,
} from './config-package-integrity';
import {
  configPackageExpiresAt,
  configPackageImportBlockerCodes,
  evaluateConfigPackageImportGate,
  readAllowedSourceEnvironments,
  readMaxAgeDays,
  type ConfigPackageImportGate,
} from './config-package-import-policy';
import type {
  ConfigPackage,
  ConfigPackageHeader,
  ConfigPackageImportPolicy,
  ConfigPackageImportReport,
  ConfigPackageMappings,
  ConfigPackageReplayState,
  ConfigReferenceIndex,
} from './config-package.types';
import { loadConfigReferenceIndex } from './load-config-reference-index';
import { ConfigPackageFormatError, parseConfigPackage } from './parse-config-package';
import { resolvePortableConfig, type PortableConfigResolution } from './resolve-portable-config';
import { StepUpPolicyService } from '../../security/step-up-policy.service';
import { stepUpPurposes } from '../../security/step-up-purposes';

export type ConfigPackageImportOptions = {
  readonly mappings: ConfigPackageMappings;
  readonly applyEnvironmentBound: boolean;
  readonly confirmUnsigned: boolean;
};

/**
 * W3.65 (`BA-config-versioning-13`): `confirmUnsigned` used to be a boolean the same
 * operator could tick on the same screen as the import, with nothing else in between.
 * It stays possible — an installation without a key ring has no other way to accept a
 * file — but it now costs a fresh identity proof, exactly like the export that produced
 * the file, and the proof is written to the audit entry.
 */
export type ConfigPackageImportStepUp = {
  readonly code?: string;
  readonly sessionId?: string | null;
};

/**
 * Paket 2.9 (K4): export a config version as an environment-neutral package
 * and import one as a new DRAFT version. Import never activates anything; the
 * existing validate → diff → shadow → activate → rollback flow takes over.
 */
@Injectable()
export class ConfigPackageService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly repository: ConfigVersioningRepository,
    private readonly settingsService: SettingsService,
    @Inject(SETTINGS_REGISTRY) private readonly registry: SettingsRegistry,
    private readonly configurationLoader: ConfigVersioningConfigurationLoader,
    private readonly stepUpPolicy: StepUpPolicyService,
  ) {}

  /**
   * W3.31 (`BA-config-versioning-07`): the export left the building with nothing
   * but `settings.write` in hand.
   *
   * A package carries every non-secret private setting of this installation, and on
   * request the environment-bound ones too - exactly the values that must not leave
   * a production stack. Two rules now stand in front of it:
   *
   * 1. a **fresh identity proof** for the `config-export` purpose (current TOTP code
   *    or the single-use passkey marker), the same fail-closed boundary the other
   *    privileged operations use;
   * 2. `includeEnvironmentBound` additionally requires a **local SUPER_ADMIN**;
   *    a scoped admin cannot talk their way into the environment-bound variant.
   *
   * The proof and the method land in the audit entry, so "who took a copy" has an
   * answer that does not depend on the access log.
   */
  async exportPackage(
    id: string,
    options: { readonly includeEnvironmentBound: boolean },
    actorUserId: string | null,
    stepUp: { readonly code?: string; readonly sessionId?: string | null } = {},
  ): Promise<{ readonly fileName: string; readonly body: ConfigPackage }> {
    await requireConfigVersioningEnabled(this.configurationLoader);
    if (actorUserId === null) {
      // No subject, no identity to confirm: a worker or an unauthenticated caller
      // never exports private configuration. Same 401 contract as every other
      // step-up consumer, so the client's dialog already knows what to do.
      throw new UnauthorizedException({
        code: 'IDENTITY_CONFIRMATION_REQUIRED',
        method: 'totp',
      });
    }
    const stepUpMethod = await this.stepUpPolicy.assertConfirmed({
      caller: { subjectId: actorUserId, sessionId: stepUp.sessionId ?? null },
      purpose: stepUpPurposes.configExport,
      code: stepUp.code,
      requireLocalSuperAdmin: options.includeEnvironmentBound,
    });
    const record = await requireConfigVersionRecord(this.repository, id);
    // W3.68 (`BA-config-versioning-16`): an expired snapshot exports an empty package.
    // Refused by name, because the file would look valid to the target installation.
    assertConfigSnapshotRetained(record);
    // W3.67 (`BA-config-versioning-15`): exporting a snapshot that no longer matches
    // its fingerprint would put corrupted configuration on a file and ship it to
    // another installation - the one place where "it was already broken here" becomes
    // somebody else's problem.
    const snapshot = readVerifiedConfigSnapshot(record);
    const index = await loadConfigReferenceIndex(this.prisma);
    let content;
    try {
      content = buildPortableConfig(snapshot, index, {
        includeEnvironmentBound: options.includeEnvironmentBound,
        isSecret: (key) => this.isSecret(key),
      });
    } catch (error) {
      if (error instanceof PortableConfigBuildError) {
        throw new ConfigVersioningError(
          configVersioningErrorCodes.packageSourceInconsistent,
          error.missing.map((reference) => ({ code: 'missing_key', path: reference, message: reference })),
        );
      }
      throw error;
    }
    const environment = await this.environmentName();
    const ring = readConfigPackageSigningKeyRing();
    // W3.65: a ring with no resolvable active key is a misconfiguration. Falling back to
    // an unsigned export would hide it until the import on the other side refused the
    // file for a reason nobody could trace back to this screen.
    if (ring !== null && ring.activeKeyId === null) {
      throw new ConfigVersioningError(configVersioningErrorCodes.packageSigningNotConfigured);
    }
    const activeKey = ring === null ? undefined : ring.find(ring.activeKeyId!);
    const header: ConfigPackageHeader = {
      format: configPackageFormat,
      formatVersion: configPackageFormatVersion,
      appVersion: readAppVersion(),
      sourceEnvironment: environment,
      sourceVersion: record.version,
      exportedAt: new Date().toISOString(),
      includesEnvironmentBound: options.includeEnvironmentBound,
      // W3.65: the identity of *this content*, and the name of the key that vouches for
      // it. Both are inside the checksum, so neither can be edited after the fact.
      packageId: randomUUID(),
      signatureKeyId: activeKey?.keyId ?? null,
    };
    const checksum = computeConfigPackageChecksum(header, content);
    const body: ConfigPackage = {
      ...header,
      content,
      checksum,
      signature: activeKey === undefined ? null : signConfigPackageChecksum(checksum, activeKey.secret),
    };
    await recordConfigVersionAudit(this.prisma, {
      action: 'config_version.export',
      entityId: record.id,
      actorUserId,
      metadata: {
        version: record.version,
        checksum,
        signed: body.signature !== null,
        signatureKeyId: activeKey?.keyId ?? null,
        packageId: header.packageId ?? null,
        includesEnvironmentBound: options.includeEnvironmentBound,
        stepUp: stepUpMethod,
      },
    });
    const date = header.exportedAt.slice(0, 10);
    const slug = (environment || 'env').toLowerCase().replace(/[^a-z0-9-]+/g, '-').replace(/^-|-$/g, '') || 'env';
    return { fileName: `helpdesk-config-v${record.version}-${slug}-${date}.json`, body };
  }

  async previewImport(raw: unknown, options: ConfigPackageImportOptions): Promise<ConfigPackageImportReport> {
    await requireConfigVersioningEnabled(this.configurationLoader);
    const { report } = await this.resolve(raw, options);
    return report;
  }

  async importPackage(
    raw: unknown,
    options: ConfigPackageImportOptions & { readonly releaseNotes: string | undefined },
    actorUserId: string | null,
    stepUp: ConfigPackageImportStepUp = {},
  ): Promise<ConfigVersionResponse & { readonly report: ConfigPackageImportReport }> {
    await requireConfigVersioningEnabled(this.configurationLoader);
    const { pkg, report, resolution, gate, ledgerKey } = await this.resolve(raw, options);
    const first = gate.blockers[0];
    if (first === 'unresolved_references') {
      throw new ConfigVersioningError(
        configVersioningErrorCodes.packageBlocked,
        report.items
          .filter((item) => item.blocking)
          .map((item) => ({ code: item.status, path: `${item.kind}:${item.key}`, message: item.usedBy.join(', ') })),
      );
    }
    if (first !== undefined) {
      throw new ConfigVersioningError(
        configPackageImportBlockerCodes[first],
        undefined,
        this.blockerContext(first, report),
      );
    }
    // W3.65: only reached when the signature cannot be verified and this installation has
    // no key ring - the one case where a human assertion is still allowed, and the one
    // case that now needs a fresh proof of *which* human asserted it.
    let stepUpMethod: string | null = null;
    if (gate.requiresStepUp) {
      if (actorUserId === null) {
        // Same 401 contract as the export: the client's identity dialog already knows it.
        throw new UnauthorizedException({ code: 'IDENTITY_CONFIRMATION_REQUIRED', method: 'totp' });
      }
      stepUpMethod = await this.stepUpPolicy.assertConfirmed({
        caller: { subjectId: actorUserId, sessionId: stepUp.sessionId ?? null },
        purpose: stepUpPurposes.configImport,
        code: stepUp.code,
        requireLocalSuperAdmin: false,
      });
    }
    if (resolution.snapshot === null) {
      throw new ConfigVersioningError(
        configVersioningErrorCodes.packageBlocked,
        report.items
          .filter((item) => item.blocking)
          .map((item) => ({ code: item.status, path: `${item.kind}:${item.key}`, message: item.usedBy.join(', ') })),
      );
    }
    const snapshot = resolution.snapshot;
    const importMeta: JsonValue = {
      sourceEnvironment: pkg.sourceEnvironment,
      sourceVersion: pkg.sourceVersion,
      exportedAt: pkg.exportedAt,
      appVersion: pkg.appVersion,
      checksum: pkg.checksum,
      signature: report.signature,
      signatureKeyId: report.signatureKeyId,
      packageId: report.packageId,
      stepUp: stepUpMethod,
      mappings: options.mappings as JsonValue,
      applyEnvironmentBound: options.applyEnvironmentBound,
      created: report.created as unknown as JsonValue,
      skipped: report.skipped as unknown as JsonValue,
    };
    const notes =
      options.releaseNotes?.trim() ||
      `Import: ${pkg.sourceEnvironment || '?'} v${pkg.sourceVersion} (${pkg.exportedAt.slice(0, 10)})`;
    const record = await this.prisma.$transaction(async (transaction) => {
      // W3.65: claim the package **before** the version number is allocated. A replay
      // therefore fails on the primary key and rolls the whole transaction back instead
      // of burning a number and leaving a second copy of the same content behind.
      try {
        await transaction.configPackageImport.create({
          data: {
            id: ledgerKey,
            checksum: pkg.checksum,
            sourceEnvironment: pkg.sourceEnvironment,
            sourceVersion: pkg.sourceVersion,
            signature: report.signature,
            signatureKeyId: report.signatureKeyId,
            importedByUserId: actorUserId,
          },
        });
      } catch (error) {
        if (isUniqueConstraintViolation(error)) {
          throw new ConfigVersioningError(
            configVersioningErrorCodes.packageReplayed,
            undefined,
            { packageId: report.packageId, checksum: pkg.checksum },
          );
        }
        throw error;
      }
      // W3.32 (`BA-config-versioning-08`): the number is allocated under the same
      // lock `create` uses, inside the transaction that writes the row.
      const created = await createConfigVersionRow(transaction, {
        snapshot,
        releaseNotes: notes,
        createdByUserId: actorUserId,
        importMeta: importMeta as Prisma.InputJsonValue,
      });
      await transaction.configPackageImport.update({
        where: { id: ledgerKey },
        data: { configVersionId: created.id },
      });
      await recordConfigVersionAudit(transaction, {
        action: 'config_version.import',
        entityId: created.id,
        actorUserId,
        metadata: importMeta,
      });
      return {
        ...(await transaction.configVersion.findUniqueOrThrow({
          where: { id: created.id },
        })),
      };
    });
    return { ...toConfigVersionResponse(record), report };
  }

  /** W3.65: what a refusal tells the screen, so it can name the package and the source. */
  private blockerContext(
    blocker: keyof typeof configPackageImportBlockerCodes,
    report: ConfigPackageImportReport,
  ): Record<string, unknown> {
    switch (blocker) {
      case 'signature_key_unknown':
        return { signatureKeyId: report.signatureKeyId };
      case 'source_not_allowed':
        return {
          sourceEnvironment: report.header.sourceEnvironment,
          allowedSourceEnvironments: report.policy.allowedSourceEnvironments,
        };
      case 'expired':
        return { exportedAt: report.header.exportedAt, expiresAt: report.policy.expiresAt };
      case 'replayed':
        return {
          packageId: report.packageId,
          importedAt: report.replay.importedAt,
          importedByUserId: report.replay.importedByUserId,
        };
      default:
        return { signature: report.signature };
    }
  }

  private async resolve(
    raw: unknown,
    options: ConfigPackageImportOptions,
  ): Promise<{
    pkg: ConfigPackage;
    report: ConfigPackageImportReport;
    resolution: PortableConfigResolution;
    gate: ConfigPackageImportGate;
    ledgerKey: string;
  }> {
    let pkg: ConfigPackage;
    try {
      pkg = parseConfigPackage(raw);
    } catch (error) {
      if (error instanceof ConfigPackageFormatError) {
        throw new ConfigVersioningError(configVersioningErrorCodes.packageInvalid, [
          { code: 'format', path: error.path, message: error.message },
        ]);
      }
      throw error;
    }
    const { content, checksum, signature, ...headerFields } = pkg;
    const identity = headerFields.formatVersion >= configPackageIdentityFormatVersion;
    const header: ConfigPackageHeader = {
      format: headerFields.format,
      formatVersion: headerFields.formatVersion,
      appVersion: headerFields.appVersion,
      sourceEnvironment: headerFields.sourceEnvironment,
      sourceVersion: headerFields.sourceVersion,
      exportedAt: headerFields.exportedAt,
      includesEnvironmentBound: headerFields.includesEnvironmentBound,
      // W3.65: the identity fields are part of the checksum from format 2 on, so they
      // are reconstructed exactly as they were parsed - a stripped header would produce
      // a different checksum and the package would be refused as tampered with.
      ...(identity ? { packageId: headerFields.packageId, signatureKeyId: headerFields.signatureKeyId ?? null } : {}),
    };
    if (computeConfigPackageChecksum(header, content) !== checksum) {
      throw new ConfigVersioningError(configVersioningErrorCodes.packageChecksumMismatch);
    }
    const configuration = await requireConfigVersioningEnabled(this.configurationLoader);
    const [target, index] = await Promise.all([
      collectConfigSnapshot(this.prisma, this.settingsService, configuration.scopes),
      loadConfigReferenceIndex(this.prisma),
    ]);
    const resolution = resolvePortableConfig({
      content,
      target,
      index,
      mappings: options.mappings,
      applyEnvironmentBound: options.applyEnvironmentBound && header.includesEnvironmentBound,
      isKnownSetting: (key) => this.registry.getDefinition(key) !== undefined,
      isSecret: (key) => this.isSecret(key),
      newId: () => randomUUID(),
      capturedAt: new Date().toISOString(),
    });
    const ring = readConfigPackageSigningKeyRing();
    const verification = verifyConfigPackageSignatureWithRing(
      checksum,
      signature,
      headerFields.signatureKeyId ?? null,
      ring,
    );
    // W3.65: the package's own identity, or - for a format-1 file that has none - the
    // checksum, which is the only stable name those bytes have.
    const ledgerKey = pkg.packageId ?? `${configPackageChecksumLedgerPrefix}${checksum}`;
    const [privateSettings, previousImport] = await Promise.all([
      this.settingsService.getPrivateSettings(),
      this.prisma.configPackageImport.findUnique({
        where: { id: ledgerKey },
        select: { importedAt: true, importedByUserId: true },
      }),
    ]);
    const allowedSourceEnvironments = readAllowedSourceEnvironments(
      privateSettings[settingKeys.privateConfigVersioningPackageAllowedSourceEnvironments],
    );
    const maxAgeDays = readMaxAgeDays(
      privateSettings[settingKeys.privateConfigVersioningPackageMaxAgeDays],
    );
    const replay: ConfigPackageReplayState = {
      alreadyImported: previousImport !== null,
      importedAt: previousImport?.importedAt.toISOString() ?? null,
      importedByUserId: previousImport?.importedByUserId ?? null,
    };
    const policy: ConfigPackageImportPolicy = {
      allowedSourceEnvironments,
      maxAgeDays,
      signingKeysConfigured: ring !== null,
      signedPackageRequired: ring !== null,
      expiresAt: configPackageExpiresAt(header.exportedAt, maxAgeDays),
    };
    const gate = evaluateConfigPackageImportGate({
      signature: verification.state,
      sourceEnvironment: header.sourceEnvironment,
      exportedAt: header.exportedAt,
      allowedSourceEnvironments,
      maxAgeDays,
      signingKeysConfigured: ring !== null,
      confirmUnsigned: options.confirmUnsigned,
      alreadyImported: replay.alreadyImported,
      hasUnresolvedReferences: resolution.snapshot === null,
      now: new Date(),
    });
    const candidates: Partial<
      Record<ConfigPackageReferenceKind, readonly { readonly id: string; readonly key: string }[]>
    > = {};
    for (const item of resolution.items) {
      if (item.status === 'resolved' || !mappableReferenceKinds.includes(item.kind)) continue;
      if (candidates[item.kind] === undefined) candidates[item.kind] = candidateList(index, item.kind);
    }
    const report: ConfigPackageImportReport = {
      header,
      candidates,
      checksum,
      checksumValid: true,
      signature: verification.state,
      signatureKeyId: verification.keyId,
      packageId: pkg.packageId ?? null,
      replay,
      policy,
      items: resolution.items,
      settings: resolution.settings,
      created: resolution.created,
      skipped: resolution.skipped,
      blockingCount: resolution.blockingCount,
      // W3.65: one verdict, computed in one place - the preview renders what the import
      // enforces, so "canImport" can no longer be true on a package the server refuses.
      canImport: gate.blockers.length === 0,
      blockers: gate.blockers,
    };
    return { pkg, report, resolution, gate, ledgerKey };
  }

  private isSecret(key: string): boolean {
    return this.registry.getDefinition(key)?.visibility === 'secret';
  }

  private async environmentName(): Promise<string> {
    const settings = await this.settingsService.getPrivateSettings();
    const value = settings[settingKeys.privateConfigVersioningEnvironmentName];
    return typeof value === 'string' ? value.trim() : '';
  }
}

function candidateList(
  index: ConfigReferenceIndex,
  kind: ConfigPackageReferenceKind,
): readonly { readonly id: string; readonly key: string }[] {
  const source =
    kind === 'organizationalUnit'
      ? index.organizationalUnits
      : kind === 'group'
        ? index.groups
        : kind === 'service'
          ? index.services
          : kind === 'serviceCategory'
            ? index.serviceCategories
            : kind === 'policyPack'
              ? index.policyPacks
              : [];
  return [...source].sort((left, right) => left.key.localeCompare(right.key));
}

/**
 * W3.65: the ledger's primary key is the package identity, so a second import of the
 * same file fails here. Prisma reports that as `P2002`; matching on the code instead of
 * the class keeps the check stable across generated clients.
 */
function isUniqueConstraintViolation(error: unknown): boolean {
  return (
    typeof error === 'object' &&
    error !== null &&
    (error as { code?: unknown }).code === 'P2002'
  );
}

function readAppVersion(): string {
  return (process.env.APP_VERSION ?? process.env.SOURCE_COMMIT ?? '').trim().slice(0, 64);
}
