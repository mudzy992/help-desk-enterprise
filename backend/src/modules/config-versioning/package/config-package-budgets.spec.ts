import {
  configPackageBudgets,
  configPackageSettingKeyPattern,
  isConfigPackageSettingValue,
  readConfigPackageBudgetViolation,
} from './config-package-budgets';
import { computeConfigPackageChecksum, signConfigPackageChecksum } from './config-package-integrity';
import type { ConfigPackageHeader } from './config-package.types';
import { ConfigPackageFormatError, parseConfigPackage } from './parse-config-package';

/*
 * W3.66 (`BA-config-versioning-14`): W3.65 bounded the document, this bounds the fields.
 *
 * A package could stay inside every global ceiling and still carry 19 000 routing rules,
 * 20 000 form versions, a 60 KB template body or `settings` holding arbitrary JSON — the
 * plan, the validation list and the audit provenance all grow with the file. Each field
 * now has its own budget, and the refusal names the field so an operator can see what is
 * out of budget.
 */
const header: ConfigPackageHeader = {
  format: 'helpdesk-config-package',
  formatVersion: 2,
  appVersion: '1.0.0',
  sourceEnvironment: 'staging',
  sourceVersion: 4,
  exportedAt: '2026-10-20T09:00:00.000Z',
  includesEnvironmentBound: false,
  packageId: '3f2b8c1e-9a4d-4c77-8f10-2b6d5e7a9c01',
  signatureKeyId: 'primary',
};

/** A package shaped like a real export: one of everything, small. */
function realisticContent(): Record<string, unknown> {
  return {
    scopes: ['sla'],
    settings: {
      'public.maintenance.enabled': true,
      'private.configVersioning.packageImport.maxAgeDays': 7,
      'public.branding.portalName': 'eHelpDesk',
    },
    routing: {
      rules: [{ originUnit: 'IT', service: 'vpn', group: 'it-support' }],
    },
    sla: {
      calendars: [
        {
          key: 'BH_STANDARD',
          name: 'BH Standard',
          timezone: 'Europe/Sarajevo',
          weeklyHours: {
            '1': [
              { start: '08:00', end: '12:00' },
              { start: '12:30', end: '16:00' },
            ],
            '2': [{ start: '08:00', end: '16:00' }],
          },
          isActive: true,
          holidays: [{ date: '2027-01-01', name: 'Nova godina' }],
        },
      ],
      profiles: [
        {
          key: 'INCIDENT',
          name: 'Incident',
          description: null,
          calendar: 'BH_STANDARD',
          isActive: true,
        },
      ],
      rules: [
        {
          profile: 'INCIDENT',
          priority: 'HIGH',
          responseMinutes: 15,
          resolutionMinutes: 240,
          evaluationOrder: 1,
          organizationalUnit: null,
          service: null,
        },
      ],
      escalations: [
        {
          profile: 'INCIDENT',
          triggerOffsetMinutes: 60,
          targetGroup: 'it-support',
        },
      ],
      priorityMatrix: [{ impact: 'high', urgency: 'high', priority: 'HIGH' }],
    },
    catalog: {
      services: [
        {
          slug: 'vpn',
          name: 'VPN',
          category: 'network',
          lifecycle: 'production',
          availability: '24x7',
          classification: 'internal',
          requiresApproval: false,
          isConfidentialDefault: false,
          autoAssignStrategy: 'round-robin',
          slaProfile: 'INCIDENT',
          policyPack: null,
        },
      ],
    },
    forms: {
      versions: [
        {
          service: 'vpn',
          version: 1,
          schema: {
            fields: [
              {
                key: 'description',
                type: 'textarea',
                required: true,
                maxLength: 2_000,
              },
              { key: 'urgency', type: 'select', options: ['low', 'high'] },
            ],
          },
          status: 'published',
        },
      ],
    },
    templates: {
      responseTemplates: [
        {
          name: 'Primljeno',
          bodyBs: 'Vaš zahtjev je zaprimljen.',
          bodyEn: 'Your request has been received.',
          kind: 'REPLY',
          tags: ['auto'],
          isActive: true,
          deletedAt: null,
        },
      ],
      playbooks: [
        {
          name: 'Restart VPN',
          description: null,
          isActive: true,
          deletedAt: null,
          steps: [
            {
              stepKey: 'restart',
              position: 0,
              title: 'Restartuj servis',
              instructions: 'Pokreni `systemctl restart openvpn` na gateway-u.',
              required: true,
              knowledgeArticle: null,
              responseTemplate: null,
            },
          ],
        },
      ],
    },
  };
}

function packageOf(content: Record<string, unknown> = realisticContent()): Record<string, unknown> {
  const checksum = computeConfigPackageChecksum(header, content as never);
  return {
    ...header,
    content,
    checksum,
    signature: signConfigPackageChecksum(checksum, 'k'.repeat(40)),
  };
}

function expectRefusal(mutate: (content: Record<string, unknown>) => void, pathFragment: string): string {
  const content = realisticContent();
  mutate(content);
  try {
    parseConfigPackage(packageOf(content));
  } catch (error) {
    expect(error).toBeInstanceOf(ConfigPackageFormatError);
    const formatError = error as ConfigPackageFormatError;
    expect(formatError.path).toContain(pathFragment);
    return formatError.message;
  }
  throw new Error(`expected a refusal for ${pathFragment}`);
}

describe('per-field budgets (W3.66)', () => {
  it('accepts a package shaped like a real export', () => {
    const parsed = parseConfigPackage(packageOf());
    expect(parsed.content.settings['public.maintenance.enabled']).toBe(true);
    expect(parsed.content.sla.calendars).toHaveLength(1);
    expect(parsed.content.templates?.playbooks?.[0]?.steps).toHaveLength(1);
  });

  it('keeps every budget a positive integer and above what a real installation carries', () => {
    for (const [name, budget] of Object.entries(configPackageBudgets)) {
      expect(Number.isInteger(budget)).toBe(true);
      expect(budget).toBeGreaterThan(0);
      expect(name.length).toBeGreaterThan(0);
    }
    // One entry per known setting key, one service per catalogue row of a large estate.
    expect(configPackageBudgets.settingsEntries).toBeGreaterThan(600);
    expect(configPackageBudgets.catalogServices).toBeGreaterThan(1_000);
    expect(configPackageBudgets.formVersions).toBeGreaterThan(1_000);
  });

  it('refuses a collection over its own budget and names the field', () => {
    const rules = expectRefusal((content) => {
      content.routing = {
        rules: Array.from({ length: configPackageBudgets.routingRules + 1 }, () => ({
          originUnit: 'IT',
          service: 'vpn',
          group: 'it-support',
        })),
      };
    }, 'content.routing.rules');
    expect(rules).toContain(String(configPackageBudgets.routingRules));
  });

  it('refuses form versions, settings entries and scopes over their budgets', () => {
    expectRefusal((content) => {
      const versions = (content.forms as { versions: unknown[] }).versions;
      content.forms = {
        versions: Array.from({ length: configPackageBudgets.formVersions + 1 }, () => versions[0]),
      };
    }, 'content.forms.versions');

    expectRefusal((content) => {
      const settings: Record<string, boolean> = {};
      for (let index = 0; index < configPackageBudgets.settingsEntries + 1; index += 1) {
        settings[`public.bulk.setting${index}`] = true;
      }
      content.settings = settings;
    }, 'content.settings');

    expectRefusal((content) => {
      content.scopes = Array.from({ length: configPackageBudgets.scopes + 1 }, (_, index) => `scope-${index}`);
    }, 'content.scopes');
  });

  it('refuses an oversized string in the field that carries it', () => {
    const message = expectRefusal((content) => {
      const templates = content.templates as {
        responseTemplates: Record<string, unknown>[];
      };
      templates.responseTemplates[0]!.bodyBs = 'x'.repeat(configPackageBudgets.templateBodyLength + 1);
    }, 'content.templates.responseTemplates[0].bodyBs');
    expect(message).toContain(String(configPackageBudgets.templateBodyLength));

    expectRefusal((content) => {
      const catalog = content.catalog as {
        services: Record<string, unknown>[];
      };
      catalog.services[0]!.slug = 'a'.repeat(configPackageBudgets.referenceLength + 1);
    }, 'content.catalog.services[0].slug');

    expectRefusal((content) => {
      const sla = content.sla as { calendars: Record<string, unknown>[] };
      sla.calendars[0]!.timezone = 'Z'.repeat(configPackageBudgets.timezoneLength + 1);
    }, 'content.sla.calendars[0].timezone');
  });

  it('bounds weeklyHours inside its own field: depth, size and string', () => {
    expectRefusal((content) => {
      const sla = content.sla as { calendars: Record<string, unknown>[] };
      // One level deeper than object → day array → interval → "HH:MM".
      sla.calendars[0]!.weeklyHours = {
        '1': [{ start: { hour: '08', minute: '00' }, end: '16:00' }],
      };
    }, 'content.sla.calendars[0].weeklyHours');

    expectRefusal((content) => {
      const sla = content.sla as { calendars: Record<string, unknown>[] };
      sla.calendars[0]!.weeklyHours = {
        '1': [
          {
            start: '08:00',
            end: 'x'.repeat(configPackageBudgets.weeklyHoursStringLength + 1),
          },
        ],
      };
    }, 'content.sla.calendars[0].weeklyHours');
  });

  it('bounds a form schema depth and width inside its own field', () => {
    const deep = (depth: number): unknown => {
      let node: unknown = 'leaf';
      for (let index = 0; index < depth; index += 1) node = { nested: node };
      return node;
    };
    expectRefusal((content) => {
      const forms = content.forms as { versions: Record<string, unknown>[] };
      forms.versions[0]!.schema = deep(configPackageBudgets.formSchemaDepth + 2);
    }, 'content.forms.versions[0].schema');

    expectRefusal((content) => {
      const forms = content.forms as { versions: Record<string, unknown>[] };
      const wide: Record<string, string> = {};
      for (let index = 0; index < configPackageBudgets.formSchemaKeysPerObject + 1; index += 1) {
        wide[`field${index}`] = 'text';
      }
      forms.versions[0]!.schema = wide;
    }, 'content.forms.versions[0].schema');

    // The budget is per field, not global: a schema at the edge is still accepted.
    const content = realisticContent();
    const forms = content.forms as { versions: Record<string, unknown>[] };
    forms.versions[0]!.schema = deep(configPackageBudgets.formSchemaDepth);
    expect(() => parseConfigPackage(packageOf(content))).not.toThrow();
  });

  it('checks what a setting actually is, not just that it exists', () => {
    expectRefusal((content) => {
      (content.settings as Record<string, unknown>)['public.maintenance.enabled'] = {
        nested: true,
      };
    }, 'content.settings.public.maintenance.enabled');

    expectRefusal((content) => {
      (content.settings as Record<string, unknown>)['maintenance.enabled'] = true;
    }, 'content.settings.maintenance.enabled');

    expectRefusal((content) => {
      (content.settings as Record<string, unknown>)['public.weird key'] = true;
    }, 'content.settings');

    expectRefusal((content) => {
      (content.settings as Record<string, unknown>)['public.branding.portalName'] = 'x'.repeat(
        configPackageBudgets.settingStringLength + 1,
      );
    }, 'content.settings.public.branding.portalName');

    // Numbers and booleans are what the registry stores; both stay valid.
    const content = realisticContent();
    (content.settings as Record<string, unknown>)['public.sla.warningMinutes'] = 30;
    expect(() => parseConfigPackage(packageOf(content))).not.toThrow();
  });

  it('bounds playbook steps and template tags with the table, not with scattered numbers', () => {
    expectRefusal((content) => {
      const templates = content.templates as {
        playbooks: Record<string, unknown>[];
      };
      templates.playbooks[0]!.steps = Array.from({ length: configPackageBudgets.playbookSteps + 1 }, (_, index) => ({
        stepKey: `step${index}`,
        position: index,
        title: 'Korak',
        instructions: null,
        required: true,
        knowledgeArticle: null,
        responseTemplate: null,
      }));
    }, 'content.templates.playbooks[0].steps');

    expectRefusal((content) => {
      const templates = content.templates as {
        responseTemplates: Record<string, unknown>[];
      };
      templates.responseTemplates[0]!.tags = Array.from(
        { length: configPackageBudgets.templateTags + 1 },
        (_, index) => `tag${index}`,
      );
    }, 'content.templates.responseTemplates[0].tags');
  });
});

describe('budget primitives', () => {
  it('reports the first violation of a value', () => {
    const budget = { maxDepth: 2, maxNodes: 10, maxStringLength: 4 };
    expect(readConfigPackageBudgetViolation({ a: ['ok'] }, budget)).toBeNull();
    expect(readConfigPackageBudgetViolation({ a: [{ b: ['deep'] }] }, budget)).toContain('deeper');
    expect(readConfigPackageBudgetViolation({ body: 'toolong' }, budget)).toContain('characters');
    expect(
      readConfigPackageBudgetViolation(
        Array.from({ length: 20 }, () => 'x'),
        budget,
      ),
    ).toContain('values');
    expect(readConfigPackageBudgetViolation({ a: 1, b: 2, c: 3 }, { ...budget, maxKeysPerObject: 2 })).toContain(
      'keys',
    );
  });

  it('recognises the setting keys and values this installation can store', () => {
    expect(configPackageSettingKeyPattern.test('public.maintenance.enabled')).toBe(true);
    expect(configPackageSettingKeyPattern.test('private.configVersioning.packageImport.maxAgeDays')).toBe(true);
    for (const key of ['maintenance.enabled', 'Public.maintenance', 'public.', 'public.a b']) {
      expect(configPackageSettingKeyPattern.test(key)).toBe(false);
    }
    expect(isConfigPackageSettingValue('text')).toBe(true);
    expect(isConfigPackageSettingValue(0)).toBe(true);
    expect(isConfigPackageSettingValue(false)).toBe(true);
    expect(isConfigPackageSettingValue(Number.NaN)).toBe(false);
    expect(isConfigPackageSettingValue(null)).toBe(false);
    expect(isConfigPackageSettingValue(['a'])).toBe(false);
    expect(isConfigPackageSettingValue({ a: 1 })).toBe(false);
  });
});
