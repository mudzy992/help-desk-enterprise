/**
 * Building the distinguished name of a new organizational unit in an E2E spec.
 *
 * Two rules matter, and a spec that ignores either fails with a bare
 * `400 INVALID_DISTINGUISHED_NAME` that names neither the value nor the cause.
 *
 * 1. **The tree is not a source of DNs.** `GET /organizational-units/tree` is
 *    narrowed by permission: a caller the API does not resolve as
 *    `organizationalUnit.manage` receives the *summary* projection (`id`,
 *    `name`, `type`, `parentId`) — no `distinguishedName`, no `ouPath`
 *    (W2.36, `backend/src/modules/organizational-units/get-organizational-unit-selection-tree.ts`).
 *    Nightly run 46390067905: spec 10 read `root.distinguishedName` off that
 *    tree, so the body carried the literal `OU=E2EForwardOU,undefined` and the
 *    API answered `400 INVALID_DISTINGUISHED_NAME` — on the attempt and on the
 *    retry. The contract for the DN is the **detail** route
 *    (`GET /organizational-units/:id`), which is what spec 63 already uses.
 * 2. **The relative value has to be escaped** per RFC 4514 (`,` `+` `"` `\`
 *    `<` `>` `;`, a leading `#`, a leading or trailing space), otherwise a name
 *    with a separator produces a DN that means something else.
 *
 * `childDistinguishedName` refuses to build a DN from a parent that cannot be
 * one, and its message carries the offending value, so the next red run says
 * what the stack returned instead of only `INVALID_DISTINGUISHED_NAME`.
 */

/** Characters RFC 4514 requires to be escaped inside an attribute value. */
const escapedCharacters = new Set([',', '+', '"', '\\', '<', '>', ';', '=']);

/** Escapes one relative distinguished value (RFC 4514 §2.4). */
export function escapeRdnValue(value: string): string {
  let escaped = '';
  for (const [index, character] of [...value].entries()) {
    const leading = index === 0;
    const trailing = index === value.length - 1;
    if (escapedCharacters.has(character)) {
      escaped += `\\${character}`;
    } else if (character === '#' && leading) {
      escaped += '\\#';
    } else if (character === ' ' && (leading || trailing)) {
      escaped += '\\ ';
    } else {
      escaped += character;
    }
  }
  return escaped;
}

/**
 * `OU=<escaped relative>,<parent>` — or a throw that names exactly what the
 * stack returned. A parent without an `=` is not a DN (this is how the literal
 * string `"undefined"` from an optional field is caught before the request).
 */
export function childDistinguishedName(
  parentDistinguishedName: unknown,
  relativeValue: string,
): string {
  if (typeof parentDistinguishedName !== 'string') {
    throw new Error(
      `The parent organizational unit has no distinguished name (received ${describe(parentDistinguishedName)}); ` +
        'read it from GET /organizational-units/:id — the tree may be the summary projection (id, name, type, parentId).',
    );
  }
  const parent = parentDistinguishedName.trim();
  if (parent.length === 0 || !parent.includes('=')) {
    throw new Error(
      `The parent organizational unit's distinguished name is not a DN (received ${describe(parentDistinguishedName)}).`,
    );
  }
  if (relativeValue.length === 0) {
    throw new Error('A relative distinguished name cannot be empty.');
  }
  return `OU=${escapeRdnValue(relativeValue)},${parent}`;
}

function describe(value: unknown): string {
  if (typeof value === 'string') return JSON.stringify(value);
  if (value === undefined) return 'undefined';
  if (value === null) return 'null';
  return JSON.stringify(value) ?? String(value);
}
