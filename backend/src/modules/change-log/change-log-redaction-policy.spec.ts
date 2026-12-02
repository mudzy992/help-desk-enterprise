import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { changeLogEntityTypes } from './change-log.constants';
import {
  changeLogRedactionPolicies,
  getChangeLogRedactionPolicy,
} from './change-log-redaction-policy';

/*
  W3.20 (`BA-clog-04`): the registry is only worth having if it cannot silently
  go stale. Every entity type must have an entry, and a policy that claims its
  fields are redacted upstream must point at the code that does it.
*/
const moduleRoot = join(__dirname, '..');

function source(relative: string): string {
  return readFileSync(join(moduleRoot, relative), 'utf8');
}

describe('change log redaction policy registry (W3.20)', () => {
  it('covers every entity type the module can write', () => {
    for (const entityType of Object.values(changeLogEntityTypes)) {
      expect(changeLogRedactionPolicies[entityType]).toBeDefined();
    }
  });

  it('falls back to the central deny-list for an unregistered entity', () => {
    expect(getChangeLogRedactionPolicy('sla_escalation_rule')).toEqual({
      redactedBy: 'central-only',
      fields: [],
    });
  });

  it('points settings at the visibility registry that hides secret values', () => {
    const policy = getChangeLogRedactionPolicy(changeLogEntityTypes.setting);
    expect(policy.redactedBy).toBe('settings-visibility');
    expect(policy.fields).toEqual(['value']);
    expect(source('settings/build-setting-change-log-diff.ts')).toContain(
      'loggedValue(',
    );
    expect(source('settings/settings.redaction.ts')).toContain(
      'redactIfSecret',
    );
  });

  it('points tickets at the confidential redaction in the snapshot builder', () => {
    const policy = getChangeLogRedactionPolicy(changeLogEntityTypes.ticket);
    expect(policy.redactedBy).toBe('ticket-confidential-policy');
    expect(policy.fields).toEqual(['title', 'description']);
    expect(source('tickets/record-ticket-change.ts')).toContain(
      'redactConfidentialSnapshotFields',
    );
  });

  it('keeps the central deny-list as the only mechanism for the rest', () => {
    const centralOnly = Object.values(changeLogEntityTypes).filter(
      (entityType) =>
        getChangeLogRedactionPolicy(entityType).redactedBy === 'central-only',
    );
    expect(centralOnly.length).toBeGreaterThan(5);
  });
});
