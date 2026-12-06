import { buildChangeLogDiff } from './build-change-log-diff';
import {
  changeLogRedactedValue,
  redactChangeLogDiff,
} from './change-log-redaction';
import { changeLogActions, changeLogEntityTypes } from './change-log.constants';
import type { JsonValue } from './change-log.types';

/*
  W3.20 (`BA-clog-04`). The corpus for the first test is the shared secret
  vocabulary: every name in it must be unreadable after redaction, in the
  snapshots *and* in the `changes` entries, because the row used to store the same
  value three times.
*/
const secretKeys = [
  'password',
  'passwd',
  'pwd',
  'secret',
  'clientSecret',
  'token',
  'accessToken',
  'refreshToken',
  'sessionToken',
  'apiKey',
  'accessKey',
  'privateKey',
  'signingKey',
  'recoveryCode',
  'credential',
  'authorization',
  'cookie',
  'sessionId',
];

const diffOf = (before: JsonValue, after: JsonValue) =>
  buildChangeLogDiff({
    action: changeLogActions.update,
    resourceType: changeLogEntityTypes.setting,
    resourceId: 'private.auth.mode',
    before,
    after,
  });

describe('redactChangeLogDiff (W3.20)', () => {
  it.each(secretKeys)('redacts %s everywhere it appears', (key) => {
    const { diff, redactedPaths } = redactChangeLogDiff(
      diffOf({ [key]: 'old-plaintext' }, { [key]: 'new-plaintext' }),
    );
    expect(redactedPaths).toEqual([`/${key}`]);
    expect(diff.before).toEqual({ [key]: changeLogRedactedValue });
    expect(diff.after).toEqual({ [key]: changeLogRedactedValue });
    expect(diff.changes).toEqual([
      {
        op: 'replace',
        path: `/${key}`,
        before: changeLogRedactedValue,
        after: changeLogRedactedValue,
      },
    ]);
    const serialized = JSON.stringify(diff);
    expect(serialized).not.toContain('plaintext');
  });

  it('leaves ordinary fields alone so the row still says what changed', () => {
    const { diff, redactedPaths } = redactChangeLogDiff(
      diffOf({ title: 'Old title', value: 'local' }, { title: 'New title', value: 'entra_ad' }),
    );
    expect(redactedPaths).toEqual([]);
    expect(diff).not.toHaveProperty('redactedPaths');
    expect(diff.changes).toEqual([
      { op: 'replace', path: '/title', before: 'Old title', after: 'New title' },
      { op: 'replace', path: '/value', before: 'local', after: 'entra_ad' },
    ]);
  });

  it('walks nested objects and arrays and reports the path it redacted', () => {
    const { redactedPaths } = redactChangeLogDiff(
      diffOf(
        { integration: { settings: { apiKey: 'nested-secret' } } },
        { integration: { settings: { apiKey: 'nested-secret-2' } } },
      ),
    );
    expect(redactedPaths).toEqual(['/integration/settings/apiKey']);
  });

  it('keeps the operation shape of an entry whose value it redacted', () => {
    const { diff } = redactChangeLogDiff(
      diffOf({}, { token: 'brand-new-token' }),
    );
    const [entry] = diff.changes as readonly Record<string, unknown>[];
    expect(entry).toMatchObject({ op: 'add', path: '/token', after: changeLogRedactedValue });
    expect(entry).not.toHaveProperty('before');

    const removal = redactChangeLogDiff(diffOf({ token: 'gone' }, {}));
    const [removed] = removal.diff.changes as readonly Record<string, unknown>[];
    expect(removed).toMatchObject({ op: 'remove', path: '/token', before: changeLogRedactedValue });
    expect(removed).not.toHaveProperty('after');
  });

  it('redacts a nested secret inside a changed container', () => {
    const { diff, redactedPaths } = redactChangeLogDiff(
      diffOf(
        { configuration: { password: 'a', host: 'smtp.example.com' } },
        { configuration: { password: 'b', host: 'smtp2.example.com' } },
      ),
    );
    expect(redactedPaths).toEqual(['/configuration/password']);
    expect(diff.after).toEqual({
      configuration: { password: changeLogRedactedValue, host: 'smtp2.example.com' },
    });
    expect(JSON.stringify(diff)).not.toMatch(/"password":"[ab]"/u);
  });

  it('reports every redacted path once, sorted', () => {
    const { redactedPaths } = redactChangeLogDiff(
      diffOf(
        { token: 'a', nested: { apiKey: 'b' } },
        { token: 'c', nested: { apiKey: 'd' } },
      ),
    );
    expect(redactedPaths).toEqual(['/nested/apiKey', '/token']);
  });

  /*
    W3.70 (`BA-clog-06`): the leaf token is the literal key. A key called
    `token.value` used to be split on the dot, so neither half matched the secret
    catalogue and the value was stored in plaintext.
  */
  it('redacts a dotted key by its whole name, not by the fragment after the dot', () => {
    const { diff, redactedPaths } = redactChangeLogDiff(
      diffOf({ 'token.value': 'old' }, { 'token.value': 'new' }),
    );

    expect(redactedPaths).toEqual(['/token.value']);
    expect(diff.changes).toEqual([
      {
        op: 'replace',
        path: '/token.value',
        before: changeLogRedactedValue,
        after: changeLogRedactedValue,
      },
    ]);
  });

  /*
    W3.71 (`BA-clog-07`): a list is now replaced whole, so the secret-bearing
    element is no longer its own `changes` entry. Redaction descends into the
    replaced value, so the wider entry does not become a wider leak — it names the
    element by index instead of holding it.
  */
  it('redacts secrets inside a list replaced as one value', () => {
    const { diff, redactedPaths } = redactChangeLogDiff(
      diffOf(
        { integrations: [{ id: 'hook', apiKey: 'old' }] },
        { integrations: [{ id: 'hook', apiKey: 'new' }] },
      ),
    );

    expect(redactedPaths).toEqual(['/integrations/0/apiKey']);
    expect(diff.changes).toEqual([
      {
        op: 'replace',
        path: '/integrations',
        before: [{ id: 'hook', apiKey: changeLogRedactedValue }],
        after: [{ id: 'hook', apiKey: changeLogRedactedValue }],
      },
    ]);
  });

  it('escapes the separator inside a redacted path', () => {
    const { redactedPaths } = redactChangeLogDiff(
      diffOf({ 'a/b': { password: 'x' } }, { 'a/b': { password: 'y' } }),
    );

    expect(redactedPaths).toEqual(['/a~1b/password']);
  });
});
