import {
  clampPrivacyLimit,
  decodePrivacyCursor,
  encodePrivacyCursor,
  privacyCursorWhere,
  privacyPageLimits,
  toPrivacyPage,
} from './privacy-page';
import { PrivacyError } from '../privacy.error';

type Row = { readonly id: string; readonly at: string };
const row = (id: string, at: string): Row => ({ id, at });

describe('privacy listing page (W3.54, BA-privacy-11)', () => {
  it('round-trips a cursor and keeps the sort key exact', () => {
    const encoded = encodePrivacyCursor({ k: '2026-02-03T04:05:06.000Z', id: 'clx1' });
    expect(encoded).toMatch(/^[A-Za-z0-9_-]+$/);
    expect(decodePrivacyCursor(encoded)).toEqual({ k: '2026-02-03T04:05:06.000Z', id: 'clx1' });
  });

  it('treats a missing cursor as the first page', () => {
    expect(decodePrivacyCursor(undefined)).toBeNull();
    expect(decodePrivacyCursor('   ')).toBeNull();
    expect(privacyCursorWhere('createdAt', null, 'desc')).toEqual({});
  });

  it.each([
    ['not base64 json', 'nonsense'],
    ['json but no fields', Buffer.from('{}', 'utf8').toString('base64url')],
    ['an id without a key', Buffer.from(JSON.stringify({ i: 'clx1' }), 'utf8').toString('base64url')],
    [
      'a key that is not a date',
      Buffer.from(JSON.stringify({ k: 'yesterday', i: 'clx1' }), 'utf8').toString('base64url'),
    ],
  ])('refuses %s instead of silently restarting the list', (_label, raw) => {
    expect(() => decodePrivacyCursor(raw)).toThrow(PrivacyError);
    try {
      decodePrivacyCursor(raw);
    } catch (error) {
      expect((error as PrivacyError).code).toBe('INVALID_INPUT');
    }
  });

  it('clamps the limit to the documented window', () => {
    expect(clampPrivacyLimit(undefined)).toBe(privacyPageLimits.default);
    expect(clampPrivacyLimit(0)).toBe(1);
    expect(clampPrivacyLimit(Number.NaN)).toBe(privacyPageLimits.default);
    expect(clampPrivacyLimit(10_000)).toBe(privacyPageLimits.maximum);
    expect(clampPrivacyLimit(12.9)).toBe(12);
  });

  it('proves the next page with the extra row and drops it again', () => {
    const rows = [row('a', '2026-01-03T00:00:00.000Z'), row('b', '2026-01-02T00:00:00.000Z'), row('c', '2026-01-01T00:00:00.000Z')];
    const page = toPrivacyPage({
      rows,
      limit: 2,
      total: 9,
      backlog: 4,
      cursorOf: (item) => ({ k: item.at, id: item.id }),
    });
    expect(page.items.map((item) => item.id)).toEqual(['a', 'b']);
    expect(page.total).toBe(9);
    expect(page.backlog).toBe(4);
    expect(page.limit).toBe(2);
    expect(decodePrivacyCursor(page.nextCursor ?? undefined)).toEqual({
      k: '2026-01-02T00:00:00.000Z',
      id: 'b',
    });
  });

  it('returns a null cursor on the last page', () => {
    const page = toPrivacyPage({
      rows: [row('a', '2026-01-03T00:00:00.000Z')],
      limit: 2,
      total: 1,
      cursorOf: (item) => ({ k: item.at, id: item.id }),
    });
    expect(page.items).toHaveLength(1);
    expect(page.nextCursor).toBeNull();
    expect(page.backlog).toBeUndefined();
  });

  it('keeps the filter intact: the cursor predicate is a separate AND term', () => {
    const cursor = decodePrivacyCursor(encodePrivacyCursor({ k: '2026-01-02T00:00:00.000Z', id: 'b' }));
    const where = privacyCursorWhere('createdAt', cursor, 'desc');
    // A `desc` cursor means "older, or same instant with a smaller id".
    expect(where).toEqual({
      OR: [
        { createdAt: { lt: new Date('2026-01-02T00:00:00.000Z') } },
        { AND: [{ createdAt: new Date('2026-01-02T00:00:00.000Z') }, { id: { lt: 'b' } }] },
      ],
    });
    // Merging by spread would clobber a filter that uses `OR` (the candidate
    // register does), which is why callers pass `AND: [filter, cursorPredicate]`.
    expect({ AND: [{ OR: [{ isActive: false }] }, where] }).toHaveProperty('AND.0.OR');
  });

  it('walks a list without repeating or skipping rows', () => {
    const rows: readonly Row[] = ['e', 'd', 'c', 'b', 'a'].map((id, index) =>
      row(id, new Date(Date.UTC(2026, 0, 5 - index)).toISOString()),
    );
    const seen: string[] = [];
    let cursor: string | null = null;
    for (let guard = 0; guard < 10; guard += 1) {
      const last = cursor === null ? null : decodePrivacyCursor(cursor);
      const remaining: readonly Row[] =
        last === null
          ? rows
          : rows.filter(
              (item) =>
                item.at < last.k || (item.at === last.k && item.id < last.id),
            );
      const page = toPrivacyPage<Row>({
        rows: remaining.slice(0, 3), // limit + 1, the extra row proves the next page
        limit: 2,
        total: rows.length,
        cursorOf: (item) => ({ k: item.at, id: item.id }),
      });
      seen.push(...page.items.map((item) => item.id));
      cursor = page.nextCursor;
      if (cursor === null) break;
    }
    expect(seen).toEqual(['e', 'd', 'c', 'b', 'a']);
  });
});
