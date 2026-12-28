import {
  normalizeSupportBundleExportScope,
  supportBundleArchiveEntryAllowlist,
  supportBundleExportPolicy,
  supportBundleExportScopes,
  isAllowedSupportBundleEntry,
} from './support-bundle-export-policy';

describe('support-bundle export policy (W9.18)', () => {
  it('uses a closed scope vocabulary and canonical order', () => {
    expect(supportBundleExportScopes).toEqual([
      'configuration',
      'audit',
      'recent-logs',
    ]);
    expect(normalizeSupportBundleExportScope(['recent-logs', 'configuration'])).toEqual([
      'configuration',
      'recent-logs',
    ]);
    expect(normalizeSupportBundleExportScope([])).toBeNull();
    expect(normalizeSupportBundleExportScope(['audit', 'audit'])).toBeNull();
    expect(normalizeSupportBundleExportScope(['configuration', '../secrets'])).toBeNull();
  });

  it('keeps approval, request, and retention lifetimes bounded', () => {
    expect(supportBundleExportPolicy.requestValidityMs).toBe(10 * 60_000);
    expect(supportBundleExportPolicy.approvalValidityMs).toBe(5 * 60_000);
    expect(supportBundleExportPolicy.recordRetentionMs).toBe(60 * 60_000);
    expect(supportBundleExportPolicy.maximumOpenRequests).toBe(100);
    expect(supportBundleExportPolicy.maximumListedRequests).toBe(50);
  });

  it('accepts only exact archive entry names from the allowlist', () => {
    expect(supportBundleArchiveEntryAllowlist).toEqual([
      'manifest.json',
      'config-snapshot.json',
      'audit-export.json',
      'recent-logs.jsonl',
    ]);
    for (const entry of supportBundleArchiveEntryAllowlist) {
      expect(isAllowedSupportBundleEntry(entry)).toBe(true);
    }
    expect(isAllowedSupportBundleEntry('../manifest.json')).toBe(false);
    expect(isAllowedSupportBundleEntry('credentials.env')).toBe(false);
    expect(isAllowedSupportBundleEntry('audit-export.json/../../secret')).toBe(false);
  });
});
