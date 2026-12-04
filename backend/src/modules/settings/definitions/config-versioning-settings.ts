import { definePrivateSetting } from '../registry/define-setting';
import { SettingsError } from '../settings.error';
import { settingKeys } from '../setting-keys';
import type { SettingDefinition } from '../settings.types';
import { settingCategoryIds } from '../setting-categories';

export const defaultConfigVersioningScopesCsv =
  'settings,routing,sla,service_catalog,service_forms,templates';

export const configVersioningSettings: readonly SettingDefinition[] = [
  definePrivateSetting({
    key: settingKeys.privateConfigVersioningEnabled,
    categoryId: settingCategoryIds.privateConfigVersioning,
    valueType: 'boolean',
    description: 'Enable config version snapshots, validation, and rollback',
    isRequired: true,
    defaultValue: true,
  }),
  definePrivateSetting({
    key: settingKeys.privateConfigVersioningAllowRollback,
    requires: [{ key: settingKeys.privateConfigVersioningEnabled, equals: true }],
    categoryId: settingCategoryIds.privateConfigVersioning,
    valueType: 'boolean',
    description: 'Allow permission-gated rollback to a previous config version',
    isRequired: true,
    defaultValue: true,
  }),
  definePrivateSetting({
    key: settingKeys.privateConfigVersioningValidationEnabled,
    requires: [{ key: settingKeys.privateConfigVersioningEnabled, equals: true }],
    categoryId: settingCategoryIds.privateConfigVersioning,
    valueType: 'boolean',
    description: 'Run dry-run validation before activating a config version',
    isRequired: true,
    defaultValue: true,
  }),
  definePrivateSetting({
    key: settingKeys.privateConfigVersioningValidationBlockActivationOnError,
    requires: [{ key: settingKeys.privateConfigVersioningValidationEnabled, equals: true }],
    categoryId: settingCategoryIds.privateConfigVersioning,
    valueType: 'boolean',
    description: 'Block activation when dry-run validation returns errors',
    isRequired: true,
    defaultValue: true,
  }),
  definePrivateSetting({
    key: settingKeys.privateConfigVersioningShadowModeEnabled,
    requires: [{ key: settingKeys.privateConfigVersioningEnabled, equals: true }],
    categoryId: settingCategoryIds.privateConfigVersioning,
    valueType: 'boolean',
    description:
      'Compare candidate routing and SLA resolution against the active version without applying it',
    isRequired: true,
    defaultValue: true,
  }),
  // W3.64 (`BA-config-versioning-12`): shadow mode was a report. These two make it
  // possible for the report to be a gate, and say what "acceptable" means - the ratio
  // is judged against the ticket sample, and an empty sample is never an acceptance.
  definePrivateSetting({
    key: settingKeys.privateConfigVersioningShadowRequireAcceptedRun,
    requires: [
      { key: settingKeys.privateConfigVersioningShadowModeEnabled, equals: true },
    ],
    categoryId: settingCategoryIds.privateConfigVersioning,
    valueType: 'boolean',
    description:
      'Refuse activation unless the version carries an accepted shadow run (default: shadow is advice, not a gate)',
    isRequired: true,
    defaultValue: false,
  }),
  definePrivateSetting({
    key: settingKeys.privateConfigVersioningShadowMaxMismatchRatio,
    requires: [
      { key: settingKeys.privateConfigVersioningShadowModeEnabled, equals: true },
    ],
    categoryId: settingCategoryIds.privateConfigVersioning,
    valueType: 'number',
    description:
      'Share of sampled tickets allowed to resolve differently for a shadow run to pass (0-1, default 0.1)',
    isRequired: true,
    defaultValue: 0.1,
    assertValue: (value) => {
      if (typeof value !== 'number' || !Number.isFinite(value) || value < 0 || value > 1) {
        throw new SettingsError('Shadow mismatch ratio must be a number between 0 and 1');
      }
    },
  }),
  definePrivateSetting({
    key: settingKeys.privateConfigVersioningScopesCsv,
    categoryId: settingCategoryIds.privateConfigVersioning,
    valueType: 'string',
    description:
      'Comma-separated snapshot scopes: settings, routing, sla, service_catalog, service_forms',
    isRequired: true,
    defaultValue: defaultConfigVersioningScopesCsv,
  }),
  definePrivateSetting({
    key: settingKeys.privateConfigVersioningEnvironmentName,
    categoryId: settingCategoryIds.privateConfigVersioning,
    valueType: 'string',
    description:
      'Name of this installation (e.g. staging, production) written into exported configuration packages',
    isRequired: false,
    defaultValue: '',
  }),
];
