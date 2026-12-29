import {
  isCanonicalSupportBundleAuditSelection,
  normalizeSupportBundleAuditSelection,
  sameSupportBundleAuditSelection,
  supportBundleAuditSelectionToWindow,
} from './support-bundle-audit-policy';

describe('support-bundle date-only audit selection (W9.20)', () => {
  const now = new Date('2026-10-29T12:34:56.000Z');

  it('accepts an inclusive 31-calendar-day UTC window and converts its upper day to an exclusive midnight', () => {
    const selection = normalizeSupportBundleAuditSelection(
      {
        fromDate: '2026-09-29',
        throughDate: '2026-10-29',
        organizationalUnitId: 'ou_north-1',
      },
      now,
    );

    expect(selection).toEqual({
      fromDate: '2026-09-29',
      throughDate: '2026-10-29',
      organizationalUnitId: 'ou_north-1',
    });
    expect(supportBundleAuditSelectionToWindow(selection!)).toEqual({
      from: new Date('2026-09-29T00:00:00.000Z'),
      until: new Date('2026-10-30T00:00:00.000Z'),
    });
  });

  it('accepts one day and rejects an inclusive 32-day window, reversed dates, and future dates', () => {
    expect(
      normalizeSupportBundleAuditSelection(
        {
          fromDate: '2026-10-29',
          throughDate: '2026-10-29',
          organizationalUnitId: null,
        },
        now,
      ),
    ).toEqual({
      fromDate: '2026-10-29',
      throughDate: '2026-10-29',
      organizationalUnitId: null,
    });
    for (const selection of [
      {
        fromDate: '2026-09-28',
        throughDate: '2026-10-29',
        organizationalUnitId: null,
      },
      {
        fromDate: '2026-10-30',
        throughDate: '2026-10-29',
        organizationalUnitId: null,
      },
      {
        fromDate: '2026-10-29',
        throughDate: '2026-10-30',
        organizationalUnitId: null,
      },
    ]) {
      expect(normalizeSupportBundleAuditSelection(selection, now)).toBeNull();
    }
  });

  it('rejects non-date calendar values, non-canonical shape, and malformed OU IDs', () => {
    for (const selection of [
      {
        fromDate: '2026-02-29',
        throughDate: '2026-03-01',
        organizationalUnitId: null,
      },
      {
        fromDate: '2026-10-01T00:00:00.000Z',
        throughDate: '2026-10-02',
        organizationalUnitId: null,
      },
      {
        fromDate: '2026-10-01',
        throughDate: '2026-10-02',
        organizationalUnitId: '',
      },
      {
        fromDate: '2026-10-01',
        throughDate: '2026-10-02',
        organizationalUnitId: 'contains/slash',
      },
      {
        fromDate: '2026-10-01',
        throughDate: '2026-10-02',
        organizationalUnitId: `ou_${'x'.repeat(126)}`,
      },
      {
        fromDate: '2026-10-01',
        throughDate: '2026-10-02',
        organizationalUnitId: null,
        extra: true,
      },
    ]) {
      expect(normalizeSupportBundleAuditSelection(selection, now)).toBeNull();
    }
    expect(normalizeSupportBundleAuditSelection(null, now)).toBeNull();
    expect(normalizeSupportBundleAuditSelection({}, now)).toBeNull();
  });

  it('keeps stored selection shape canonical without reinterpreting its creation-time future bound', () => {
    const stored = {
      fromDate: '2026-10-30',
      throughDate: '2026-10-30',
      organizationalUnitId: null,
    } as const;

    expect(isCanonicalSupportBundleAuditSelection(stored)).toBe(true);
    expect(normalizeSupportBundleAuditSelection(stored, now)).toBeNull();
  });

  it('compares only the canonical date/OU fields', () => {
    const selection = {
      fromDate: '2026-10-01',
      throughDate: '2026-10-29',
      organizationalUnitId: null,
    } as const;

    expect(sameSupportBundleAuditSelection(selection, { ...selection })).toBe(true);
    expect(sameSupportBundleAuditSelection(selection, null)).toBe(false);
    expect(sameSupportBundleAuditSelection(null, null)).toBe(true);
    expect(
      sameSupportBundleAuditSelection(selection, {
        ...selection,
        organizationalUnitId: 'ou_north',
      }),
    ).toBe(false);
  });
});
