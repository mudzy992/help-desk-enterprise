import { createConfigSnapshotFixture } from './create-config-snapshot-fixture';
import { projectConfigSnapshotToScopes } from './project-config-snapshot-to-scopes';

/*
 * W3.29 (`BA-config-versioning-06`): the diff and the preflight plan must describe
 * only the domains the activation will touch. A settings-only installation that
 * sees "12 routing changes" is being told about changes that cannot happen.
 */
describe('projectConfigSnapshotToScopes', () => {
  const snapshot = createConfigSnapshotFixture();

  it('empties every domain that is out of scope and keeps the rest untouched', () => {
    const projected = projectConfigSnapshotToScopes(snapshot, ['settings']);

    expect(projected.settings).toEqual(snapshot.settings);
    expect(projected.routing.rules).toEqual([]);
    expect(projected.sla.calendars).toEqual([]);
    expect(projected.catalog.services).toEqual([]);
    expect(projected.forms.versions).toEqual([]);
    expect(projected.templates).toBeUndefined();
  });

  /*
   * W3.80 (`BA-clog-16`): "not collected" must be an **absent** key, not a key whose
   * value is `undefined` - `JSON.stringify` silently drops the latter, so the payload
   * the change-log diff measured would not be the payload that got stored. The writer
   * refuses `undefined` outright, which is how this surfaced.
   */
  it('omits an out-of-scope section instead of setting it to undefined', () => {
    const projected = projectConfigSnapshotToScopes(snapshot, ['settings']);

    expect(Object.keys(projected)).not.toContain('templates');
    expect(JSON.parse(JSON.stringify(projected))).toEqual(
      JSON.parse(JSON.stringify({ ...projected, templates: undefined })),
    );
  });

  it('keeps catalog and forms together (one domain, two sections)', () => {
    const projected = projectConfigSnapshotToScopes(snapshot, ['catalog']);

    expect(projected.catalog.services.length).toBeGreaterThan(0);
    expect(projected.forms.versions.length).toBeGreaterThan(0);
    expect(projected.settings).toEqual({});
  });

  it('is the identity when everything is in scope', () => {
    const projected = projectConfigSnapshotToScopes(snapshot, [
      'settings',
      'routing',
      'sla',
      'catalog',
      'templates',
    ]);

    expect(projected.settings).toEqual(snapshot.settings);
    expect(projected.routing).toEqual(snapshot.routing);
    expect(projected.sla).toEqual(snapshot.sla);
    expect(projected.templates).toEqual(snapshot.templates);
  });
});
