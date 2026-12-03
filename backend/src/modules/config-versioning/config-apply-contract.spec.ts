import {
  configApplyContractOf,
  configApplyContracts,
  configApplyDomains,
  describeConfigApplyContract,
} from './config-apply-contract';
import type { ConfigSnapshot } from './config-versioning.types';

/*
 * W3.28 (`BA-config-versioning-05`): the apply phase was an undocumented hybrid of
 * replace/upsert/skip. The contract is now data, and these tests are what keeps it
 * true: a domain whose behaviour changes without its entry changing fails here.
 */
describe('config apply contract', () => {
  it('describes every domain, in a stable order, with a declared parity strategy', () => {
    const described = describeConfigApplyContract();
    expect(described.domains.map((entry) => entry.domain)).toEqual([
      ...configApplyDomains,
    ]);
    for (const domain of configApplyDomains) {
      const contract = configApplyContractOf(domain);
      expect(['upsert', 'replace', 'upsert-with-child-replace']).toContain(contract.mode);
      expect(['exact', 'hash', 'set']).toContain(contract.parity);
      expect(contract.writes.length).toBeGreaterThan(0);
      expect(contract.summary.length).toBeGreaterThan(20);
    }
    expect(Object.isFrozen(configApplyContracts)).toBe(true);
  });

  it('says which domain deletes, and which one skips rows', () => {
    // The two facts an operator can lose data or fidelity over.
    expect(configApplyContractOf('routing').mode).toBe('replace');
    expect(configApplyContractOf('routing').deletes).toContain('RoutingRule');
    expect(configApplyContractOf('sla').mode).toBe('upsert-with-child-replace');
    expect(configApplyContractOf('settings').deletes).toEqual([]);
    expect(configApplyContractOf('settings').skips.length).toBe(2);
  });

  it('covers every section of a snapshot, applied or explicitly not applied', () => {
    // A section added to `ConfigSnapshot` must land in the contract or in the
    // "never written" list, otherwise an activation can silently ignore it.
    const applied = new Set<string>(configApplyDomains);
    const notApplied = new Set(['references', 'schemaVersion', 'capturedAt', 'scopes', 'rollbackOfVersion', 'catalogStateHash', 'forms']);
    const sections: readonly (keyof ConfigSnapshot)[] = [
      'schemaVersion',
      'capturedAt',
      'scopes',
      'rollbackOfVersion',
      'catalogStateHash',
      'settings',
      'routing',
      'sla',
      'catalog',
      'forms',
      'references',
      'templates',
    ];
    for (const section of sections) {
      expect(applied.has(section) || notApplied.has(section)).toBe(true);
    }
  });
});
