import type { JsonValue } from './change-log.types';

/**
 * W3.75 (`BA-clog-11`): `unknown` in, JSON value or a reason out.
 *
 * The persisted diff is `Json` in the database, and Prisma returns it typed as
 * `unknown` — correctly, because the column can hold anything a bug, a manual
 * `UPDATE`, an older release or a future one put there. Every reader cast that
 * `unknown` to `JsonValue`, which is a promise the data never made: a value that
 * is not JSON (a `Date` from a test double, `NaN` from arithmetic, an object with
 * a `toJSON`, a cycle) then travelled into the diff renderer and out of the API.
 *
 * This reader is the check behind the cast. It walks the value **iteratively**
 * and keeps the ancestor chain of each container, so
 *
 * - a self-referencing value is rejected instead of exhausting the stack, and a
 *   value that merely shares a child with another branch (legal JSON) is not;
 * - deep nesting costs heap, not call frames.
 *
 * What it deliberately does **not** do is impose size or depth limits: those are
 * a write-side budget (`BA-clog-16`), and refusing to *read* a row because it is
 * large would turn a data that already exists into a row that cannot be shown.
 */
export type JsonReadResult =
  | { readonly ok: true; readonly value: JsonValue }
  | { readonly ok: false; readonly reason: string };

export function readJsonValue(raw: unknown): JsonReadResult {
  const pending: { readonly value: unknown; readonly ancestors: Ancestor | null }[] = [
    { value: raw, ancestors: null },
  ];
  while (pending.length > 0) {
    const frame = pending.pop();
    if (frame === undefined) {
      break;
    }
    const { value, ancestors } = frame;
    if (value === null || typeof value === 'string' || typeof value === 'boolean') {
      continue;
    }
    if (typeof value === 'number') {
      if (!Number.isFinite(value)) {
        return { ok: false, reason: 'a number is not finite' };
      }
      continue;
    }
    if (typeof value !== 'object') {
      return { ok: false, reason: `a ${typeof value} is not a JSON value` };
    }
    for (let ancestor = ancestors; ancestor !== null; ancestor = ancestor.parent) {
      if (ancestor.value === value) {
        return { ok: false, reason: 'the value contains itself' };
      }
    }
    if (!Array.isArray(value) && !isPlainObject(value)) {
      return { ok: false, reason: 'an object is not a plain JSON object' };
    }
    const next: Ancestor = { value, parent: ancestors };
    /* Only own enumerable properties are JSON; a `toJSON` method or a prototype
       chain would silently turn into something else during serialization. */
    for (const child of Object.values(value)) {
      pending.push({ value: child, ancestors: next });
    }
  }
  return { ok: true, value: raw as JsonValue };
}

type Ancestor = { readonly value: object; readonly parent: Ancestor | null };

function isPlainObject(value: object): boolean {
  const prototype = Object.getPrototypeOf(value) as object | null;
  return prototype === null || prototype === Object.prototype;
}
