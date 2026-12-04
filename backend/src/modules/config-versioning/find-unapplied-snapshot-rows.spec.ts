import type { ConfigApplyDomain } from './config-apply-contract';
import { createConfigSnapshotFixture } from './create-config-snapshot-fixture';
import { findUnappliedSnapshotRows } from './find-unapplied-snapshot-rows';
import type {
  ConfigPlaybookSnapshot,
  ConfigResponseTemplateSnapshot,
  ConfigServiceSnapshot,
  ConfigSnapshot,
} from './config-versioning.types';

const allDomains: readonly ConfigApplyDomain[] = ['settings', 'routing', 'sla', 'catalog', 'templates'];

const base = createConfigSnapshotFixture();
const baseService = base.catalog.services[0] as ConfigServiceSnapshot;
const baseForm = base.forms.versions[0] as ConfigSnapshot['forms']['versions'][number];
const baseTemplate: ConfigResponseTemplateSnapshot = {
  id: 'template-1',
  name: 'Reply',
  bodyBs: 'Tijelo',
  bodyEn: null,
  kind: 'REPLY',
  tags: [],
  isActive: true,
  deletedAt: null,
};
const basePlaybook: ConfigPlaybookSnapshot = {
  id: 'playbook-1',
  name: 'Checklist',
  description: null,
  isActive: true,
  version: 1,
  deletedAt: null,
};

function desired(overrides: Partial<ConfigSnapshot> = {}): ConfigSnapshot {
  return createConfigSnapshotFixture({
    catalog: {
      services: [serviceSnapshot('service-vpn'), serviceSnapshot('service-mail')],
    },
    forms: {
      versions: [formSnapshot('form-1'), formSnapshot('form-2')],
    },
    templates: {
      responseTemplates: [templateSnapshot('template-1'), templateSnapshot('template-2')],
      playbooks: [playbookSnapshot('playbook-1')],
    },
    ...overrides,
  });
}

function serviceSnapshot(id: string): ConfigServiceSnapshot {
  return { ...baseService, id, slug: id, name: id };
}

function formSnapshot(id: string): ConfigSnapshot['forms']['versions'][number] {
  return { ...baseForm, id };
}

function templateSnapshot(id: string): ConfigResponseTemplateSnapshot {
  return { ...baseTemplate, id, name: id };
}

function playbookSnapshot(id: string): ConfigPlaybookSnapshot {
  return { ...basePlaybook, id, name: id };
}

/** What the apply produced when it wrote every row the snapshot carried. */
function fullyApplied(base: ConfigSnapshot): ConfigSnapshot {
  return base;
}

describe('findUnappliedSnapshotRows (BA-config-versioning-11)', () => {
  it('reports nothing when the apply wrote every row the snapshot carried', () => {
    const snapshot = desired();

    expect(findUnappliedSnapshotRows(snapshot, fullyApplied(snapshot), allDomains)).toEqual([]);
  });

  it('names a catalog service and a form version the apply dropped', () => {
    const snapshot = desired();
    const applied: ConfigSnapshot = {
      ...snapshot,
      catalog: { services: [serviceSnapshot('service-vpn')] },
      forms: { versions: [formSnapshot('form-1')] },
    };

    const rows = findUnappliedSnapshotRows(snapshot, applied, allDomains);

    expect(rows).toEqual([
      { domain: 'catalog', path: 'catalog.services.service-mail', code: 'ROW_NOT_APPLIED_CATALOG' },
      { domain: 'catalog', path: 'forms.versions.form-2', code: 'ROW_NOT_APPLIED_CATALOG' },
    ]);
  });

  it('names a template and a playbook the apply dropped', () => {
    const snapshot = desired();
    const applied: ConfigSnapshot = {
      ...snapshot,
      templates: {
        responseTemplates: [templateSnapshot('template-1')],
        playbooks: [],
      },
    };

    expect(findUnappliedSnapshotRows(snapshot, applied, allDomains)).toEqual([
      { domain: 'templates', path: 'templates.responseTemplates.template-2', code: 'ROW_NOT_APPLIED_TEMPLATES' },
      { domain: 'templates', path: 'templates.playbooks.playbook-1', code: 'ROW_NOT_APPLIED_TEMPLATES' },
    ]);
  });

  it('names routing and sla rows, keying the priority matrix on impact:urgency', () => {
    const snapshot = desired();
    const applied: ConfigSnapshot = {
      ...snapshot,
      routing: { ...snapshot.routing, rules: [] },
      sla: {
        ...snapshot.sla,
        calendars: [],
        priorityMatrix: snapshot.sla.priorityMatrix.slice(1),
      },
    };

    const rows = findUnappliedSnapshotRows(snapshot, applied, allDomains);

    expect(rows).toEqual([
      { domain: 'routing', path: 'routing.rules.rule-1', code: 'ROW_NOT_APPLIED_ROUTING' },
      { domain: 'sla', path: 'sla.calendars.cal-1', code: 'ROW_NOT_APPLIED_SLA' },
      {
        domain: 'sla',
        path: `sla.priorityMatrix.${snapshot.sla.priorityMatrix[0]?.impact}:${snapshot.sla.priorityMatrix[0]?.urgency}`,
        code: 'ROW_NOT_APPLIED_SLA',
      },
    ]);
  });

  it('only asks about domains the activation owns', () => {
    const snapshot = desired();
    const applied: ConfigSnapshot = {
      ...snapshot,
      catalog: { services: [] },
      templates: { responseTemplates: [], playbooks: [] },
    };

    expect(findUnappliedSnapshotRows(snapshot, applied, ['settings'])).toEqual([]);
    expect(
      findUnappliedSnapshotRows(snapshot, applied, ['catalog']).every((row) => row.domain === 'catalog'),
    ).toBe(true);
    expect(findUnappliedSnapshotRows(snapshot, applied, ['templates'])).toHaveLength(3);
  });

  it('does not treat a header-only template section as a missing domain', () => {
    const snapshot = desired({ templates: undefined });
    const applied: ConfigSnapshot = { ...snapshot, templates: undefined };

    expect(findUnappliedSnapshotRows(snapshot, applied, allDomains)).toEqual([]);
  });
});
