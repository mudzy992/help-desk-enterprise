import {
  configVersionPageLimit,
  readConfigVersionPageCursor,
  toConfigVersionPage,
} from './config-version-page';
import { configSnapshotLimits, configVersioningErrorCodes } from './config-versioning.constants';
import { ConfigVersioningError } from './config-versioning.error';
import type { ConfigVersionResponse } from './config-versioning.types';

/*
 * W3.67 (`BA-config-versioning-15`): `GET /config-versions` answered with the whole
 * table, snapshots included. The page is ordered by the version number - unique,
 * immutable and allocated under a lock - so "continue below version N" cannot skip or
 * repeat a row while new versions are created above the page.
 */
function item(version: number): ConfigVersionResponse {
  return {
    id: `version-${version}`,
    version,
    status: 'DRAFT',
    releaseNotes: null,
    createdByUserId: null,
    activatedAt: null,
    createdAt: '2026-12-07T08:00:00.000Z',
    updatedAt: '2026-12-07T08:00:00.000Z',
    rollbackOfVersion: null,
    shadow: null,
    importedFrom: null,
    snapshotIntegrity: 'ok',
    snapshotBytes: 128,
    snapshotRedactedAt: null,
  };
}

describe('config version page (W3.67)', () => {
  it('clamps the page size instead of trusting the query string', () => {
    expect(configVersionPageLimit(undefined)).toBe(configSnapshotLimits.listPageDefault);
    expect(configVersionPageLimit(0)).toBe(1);
    expect(configVersionPageLimit(-10)).toBe(1);
    expect(configVersionPageLimit(Number.NaN)).toBe(configSnapshotLimits.listPageDefault);
    expect(configVersionPageLimit(configSnapshotLimits.listPageMax + 500)).toBe(
      configSnapshotLimits.listPageMax,
    );
    expect(configVersionPageLimit(12.7)).toBe(12);
  });

  it('reads a cursor only when it is a version number', () => {
    expect(readConfigVersionPageCursor(undefined)).toBeNull();
    expect(readConfigVersionPageCursor('42')).toBe(42);
    for (const cursor of ['', '0', '-1', 'abc', '1.5', '007x', '9999999999']) {
      try {
        readConfigVersionPageCursor(cursor);
        throw new Error(`expected ${cursor} to be refused`);
      } catch (error) {
        expect(error).toBeInstanceOf(ConfigVersioningError);
        expect((error as ConfigVersioningError).code).toBe(
          configVersioningErrorCodes.invalidCursor,
        );
      }
    }
  });

  it('reports the cursor and hasMore together, so a client never infers one from the other', () => {
    expect(toConfigVersionPage([item(9), item(8)], true)).toEqual({
      items: [item(9), item(8)],
      hasMore: true,
      nextCursor: '8',
    });
    expect(toConfigVersionPage([item(9)], false)).toEqual({
      items: [item(9)],
      hasMore: false,
      nextCursor: null,
    });
    // An empty page is not a broken page: it just has nowhere to continue.
    expect(toConfigVersionPage([], false)).toMatchObject({ items: [], nextCursor: null });
  });
});
