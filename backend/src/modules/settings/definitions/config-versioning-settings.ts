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
  // W3.91 (`BA-config-versioning-18`): the sample is stratified, and this says how
  // much of the configuration space it has to reach before its "nothing changed" means
  // anything. Default 0: coverage is reported on every run, but only an operator who
  // turns it on makes it a gate - the same reasoning as `requireAcceptedRun`.
  definePrivateSetting({
    key: settingKeys.privateConfigVersioningShadowMinCoverageRatio,
    requires: [
      { key: settingKeys.privateConfigVersioningShadowModeEnabled, equals: true },
    ],
    categoryId: settingCategoryIds.privateConfigVersioning,
    valueType: 'number',
    description:
      'Share of distinct origin unit/service/priority combinations a shadow sample must reach for the run to pass (0-1, default 0: reported, not enforced)',
    isRequired: true,
    defaultValue: 0,
    assertValue: (value) => {
      if (typeof value !== 'number' || !Number.isFinite(value) || value < 0 || value > 1) {
        throw new SettingsError('Shadow coverage ratio must be a number between 0 and 1');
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
  // W3.65 (`BA-config-versioning-13`): "import" was a permission, not a policy. A
  // package could come from any environment and be arbitrarily old; the only controls
  // were the checksum and a signature that proved possession of a shared secret.
  definePrivateSetting({
    key: settingKeys.privateConfigVersioningPackageAllowedSourceEnvironments,
    requires: [{ key: settingKeys.privateConfigVersioningEnabled, equals: true }],
    categoryId: settingCategoryIds.privateConfigVersioning,
    valueType: 'string',
    description:
      'Comma-separated source environments this installation accepts packages from (empty: any)',
    isRequired: true,
    defaultValue: '',
    assertValue: (value) => {
      if (typeof value !== 'string') {
        throw new SettingsError('Allowed package source environments must be a string');
      }
      const names = value.split(',').map((entry) => entry.trim()).filter((entry) => entry !== '');
      if (names.some((name) => name.length > 64)) {
        throw new SettingsError('A package source environment name must be at most 64 characters');
      }
    },
  }),
  definePrivateSetting({
    key: settingKeys.privateConfigVersioningPackageMaxAgeDays,
    requires: [{ key: settingKeys.privateConfigVersioningEnabled, equals: true }],
    categoryId: settingCategoryIds.privateConfigVersioning,
    valueType: 'number',
    description:
      'Reject packages exported more than this many days ago (0: no age limit)',
    isRequired: true,
    defaultValue: 0,
    assertValue: (value) => {
      if (
        typeof value !== 'number' ||
        !Number.isInteger(value) ||
        value < 0 ||
        value > 3650
      ) {
        throw new SettingsError('The package age limit must be a whole number of days between 0 and 3650');
      }
    },
  }),
];
