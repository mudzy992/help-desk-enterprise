import {
  assessAuditWebhookSecret,
  securityAuditWebhookMinimumSecretLength,
} from '../../security-audit-webhook/security-audit-webhook.key';
import { parseAuditWebhookAllowlist } from '../../security-audit-webhook/security-audit-webhook.target-policy';
import { SettingsError } from '../settings.error';
import { settingCategoryIds } from '../setting-categories';
import { settingKeys } from '../setting-keys';
import { definePrivateSetting, defineSecretSetting } from '../registry/define-setting';
import type { SettingDefinition } from '../settings.types';

/** Longest URL the export accepts; a longer value is almost certainly a paste error. */
export const securityAuditWebhookUrlMaxLength = 2048;
/** A webhook never needs more destinations than this; a longer list is a paste. */
export const securityAuditWebhookAllowedTargetsMaxEntries = 32;

/**
 * Paket 5.4.2 (stavka 3): push the `auth.*` and `security.*` audit rows to an
 * HTTP endpoint the operator runs (a SIEM collector, a log pipeline, a webhook
 * receiver).
 *
 * W3.21 (`BA-security-audit-webhook-03`): internal targets are **not** allowed on
 * purpose any more. The worker resolves the hostname and refuses loopback,
 * link-local/metadata and private addresses unless the operator allowlisted the
 * exact host or a CIDR covering it, and plaintext `http:` needs the explicit risk
 * exception below. The two settings here carry that policy.
 *
 * Every request is signed with HMAC-SHA256 over `timestamp + "." + body` using
 * the secret below, so the receiver can prove the origin and reject replays.
 * The secret is a `secret` setting: it is read only by the worker, is never
 * returned by the API and is never logged. Export is off by default and only
 * covers rows written after it was switched on (no backfill).
 */
export const securityAuditWebhookSettings: readonly SettingDefinition[] = [
  definePrivateSetting({
    key: settingKeys.privateSecurityAuditWebhookEnabled,
    categoryId: settingCategoryIds.privateSecurity,
    valueType: 'boolean',
    description:
      'Sends auth and security audit events to the configured webhook; off keeps the events inside the application only',
    isRequired: true,
    defaultValue: false,
    requires: [
      { key: settingKeys.privateSecurityAuditWebhookUrl, notEmpty: true },
      { key: settingKeys.privateSecurityAuditWebhookSecret, isSet: true },
    ],
  }),
  definePrivateSetting({
    key: settingKeys.privateSecurityAuditWebhookAllowedTargets,
    categoryId: settingCategoryIds.privateSecurity,
    valueType: 'string',
    description:
      'Explicit egress allowlist for the webhook: comma-separated hostnames (exact or *.suffix) or CIDR blocks; empty sends to public addresses only',
    isRequired: false,
    defaultValue: '',
    assertValue: (value) => {
      if (typeof value !== 'string') throw new SettingsError('Webhook allowlist must be text');
      if (value === '') return;
      const entries = value
        .split(/[\s,;]+/u)
        .map((entry) => entry.trim())
        .filter((entry) => entry !== '');
      if (entries.length > securityAuditWebhookAllowedTargetsMaxEntries) {
        throw new SettingsError(
          `Webhook allowlist must have at most ${securityAuditWebhookAllowedTargetsMaxEntries} entries`,
        );
      }
      const parsed = parseAuditWebhookAllowlist(value);
      if (parsed.hosts.length + parsed.ranges.length !== entries.length) {
        throw new SettingsError(
          'Webhook allowlist accepts hostnames (example.com, *.example.com) or CIDR blocks (10.0.0.0/8) only',
        );
      }
    },
  }),
  definePrivateSetting({
    key: settingKeys.privateSecurityAuditWebhookAllowInsecureHttp,
    categoryId: settingCategoryIds.privateSecurity,
    valueType: 'boolean',
    description:
      'Risk exception: lets the webhook use plaintext http instead of https; the audit payload leaves the server unencrypted',
    isRequired: false,
    defaultValue: false,
  }),
  definePrivateSetting({
    key: settingKeys.privateSecurityAuditWebhookUrl,
    categoryId: settingCategoryIds.privateSecurity,
    valueType: 'string',
    description: 'Endpoint that receives the signed batches (http or https, no user name or password in the URL)',
    isRequired: false,
    defaultValue: '',
    assertValue: (value) => {
      if (typeof value !== 'string') throw new SettingsError('Webhook URL must be text');
      if (value === '') return;
      if (value.length > securityAuditWebhookUrlMaxLength) {
        throw new SettingsError(`Webhook URL must be at most ${securityAuditWebhookUrlMaxLength} characters`);
      }
      let parsed: URL;
      try {
        parsed = new URL(value);
      } catch {
        throw new SettingsError('Webhook URL must be an absolute http or https address');
      }
      if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
        throw new SettingsError('Webhook URL must use http or https');
      }
      if (parsed.username !== '' || parsed.password !== '') {
        throw new SettingsError('Webhook URL must not contain a user name or password');
      }
    },
  }),
  defineSecretSetting({
    key: settingKeys.privateSecurityAuditWebhookSecret,
    categoryId: settingCategoryIds.privateSecurity,
    valueType: 'string',
    description: 'HMAC-SHA256 signing secret for the webhook; the receiver uses it to verify each batch',
    isRequired: false,
    requires: [{ key: settingKeys.privateSecurityAuditWebhookUrl, notEmpty: true }],
    // W3.45 (`BA-security-audit-webhook-07`): the secret is the only thing that
    // makes a forged batch impossible, so a weak one is refused at write time
    // instead of being discovered by an attacker. `webhook-secret` in the CLI
    // prints a value that passes.
    assertValue: (value) => {
      if (typeof value !== 'string') throw new SettingsError('Webhook secret must be text');
      if (value === '') return;
      const verdict = assessAuditWebhookSecret(value);
      if (!verdict.ok) throw new SettingsError(verdict.reason);
    },
  }),
  defineSecretSetting({
    key: settingKeys.privateSecurityAuditWebhookSecretPrevious,
    categoryId: settingCategoryIds.privateSecurity,
    valueType: 'string',
    description:
      'Previous webhook signing secret, kept only while the receiver is being rotated; the export falls back to it when the endpoint rejects the new key',
    isRequired: false,
    // Same strength rule: a grace key is still a signing key.
    assertValue: (value) => {
      if (typeof value !== 'string') throw new SettingsError('Previous webhook secret must be text');
      if (value === '') return;
      const verdict = assessAuditWebhookSecret(value);
      if (!verdict.ok) throw new SettingsError(verdict.reason);
    },
  }),
];

/**
 * The strength floor the export enforces, exported so the runbook and the tests
 * quote one number.
 */
export const securityAuditWebhookSecretPolicy = {
  minimumLength: securityAuditWebhookMinimumSecretLength,
} as const;
