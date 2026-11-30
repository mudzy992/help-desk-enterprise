import { expect, test } from '@playwright/test';
import {
  childDistinguishedName,
  escapeRdnValue,
} from '../helpers/distinguished-name';

/*
 * Nightly run 46390067905 (2026-11-30): spec 10 built the child DN from
 * `root.distinguishedName` of `GET /organizational-units/tree`, which is the
 * summary projection when the API does not resolve the caller as
 * `organizationalUnit.manage` — no `distinguishedName` at all. The body carried
 * `OU=E2EForwardOU,undefined` and the API answered `400 INVALID_DISTINGUISHED_NAME`
 * twice, saying nothing about the value.
 *
 * These cases pin the helper that replaced the hand-built string: the escaping
 * rules of RFC 4514, and the refusal (with the offending value in the message)
 * when the parent DN is not a DN.
 */
test.describe('organizational-unit distinguished names', () => {
  test('appends the escaped relative value to the parent DN', () => {
    expect(childDistinguishedName('OU=Direkcija,DC=local', 'E2EForwardOU')).toBe(
      'OU=E2EForwardOU,OU=Direkcija,DC=local',
    );
    // The parent is trimmed, so a DN that came back with padding still works.
    expect(childDistinguishedName('  OU=Direkcija,DC=local  ', 'E2E-OU-1')).toBe(
      'OU=E2E-OU-1,OU=Direkcija,DC=local',
    );
  });

  test('escapes the separators RFC 4514 reserves', () => {
    expect(escapeRdnValue('A,B+C')).toBe('A\\,B\\+C');
    expect(escapeRdnValue('A"B\\C')).toBe('A\\"B\\\\C');
    expect(escapeRdnValue('A<B>C;D=E')).toBe('A\\<B\\>C\\;D\\=E');
    expect(escapeRdnValue('plain value')).toBe('plain value');
  });

  test('escapes a leading hash and the outer spaces', () => {
    expect(escapeRdnValue('#hidden')).toBe('\\#hidden');
    expect(escapeRdnValue(' padded ')).toBe('\\ padded\\ ');
  });

  test('refuses a parent that cannot be a distinguished name', () => {
    // The exact shape of the nightly failure: an optional field that was absent.
    expect(() => childDistinguishedName(undefined, 'E2EForwardOU')).toThrow(
      /has no distinguished name \(received undefined\)/,
    );
    expect(() => childDistinguishedName(null, 'E2EForwardOU')).toThrow(/received null/);
    expect(() => childDistinguishedName('', 'E2EForwardOU')).toThrow(/received ""/);
    expect(() => childDistinguishedName('Direkcija/IT', 'E2EForwardOU')).toThrow(
      /is not a DN \(received "Direkcija\/IT"\)/,
    );
    expect(() => childDistinguishedName('OU=Direkcija,DC=local', '')).toThrow(
      /relative distinguished name cannot be empty/,
    );
  });
});
