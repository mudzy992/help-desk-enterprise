import { createHash } from 'node:crypto';
import type { SettingDependentReset } from './plan-dependent-resets';
import { SettingsError, settingsErrorCodes } from './settings.error';

/**
 * W3.59 (`BA-settings-09`): the confirmation modal shows a **plan** — "switching
 * this off will disable these four keys". Between the preview and the click,
 * another administrator can change exactly that list, and before this package the
 * save silently executed whatever the plan was *then*, not what the person
 * confirmed. The token is what closes that window.
 *
 * It is a **capability**, not a secret and not a signature: anybody can build one,
 * and that is fine. The server never trusts it — it recomputes the plan from the
 * current state inside the transaction and refuses the write if the recomputed
 * plan is not the one the token describes. Forgery therefore has no effect other
 * than failing, which is why no key has to be configured or rotated for this to
 * work.
 *
 * What it binds, per the finding: the **revision** the preview was read at, the
 * **key** whose switch-off was previewed, the **keys, actions and values** of the
 * plan (one digest), and the **actor** who confirmed it. `W3.26` asks "is my view
 * still current?"; this asks "is the thing I confirmed still the thing that would
 * happen?".
 */
export const settingsPreviewTokenVersion = 1;

/** Longer than any legitimate plan; a payload this size is an attack, not a plan. */
export const settingsPreviewTokenMaxLength = 2048;

const tokenPattern = /^[A-Za-z0-9_-]+$/u;

export type SettingsPreviewToken = {
  readonly version: number;
  /** The key whose switch-off was previewed. */
  readonly key: string;
  /** Who confirmed it. A different administrator must preview again. */
  readonly actorSubject: string;
  /** The settings revision the preview was read at. */
  readonly revision: bigint;
  /** Digest of the plan's keys, actions and values (see `computeSettingsResetDigest`). */
  readonly digest: string;
};

type SerializedPreviewToken = {
  readonly v: number;
  readonly k: string;
  readonly a: string;
  readonly r: string;
  readonly h: string;
};

export function computeSettingsResetDigest(
  resets: readonly Omit<SettingDependentReset, 'causedBy'>[],
): string {
  // Sorted, so the digest is about the *set* of changes and not about the order a
  // plan happened to be produced in. Values are part of it: a plan that resets the
  // same keys to different values is a different thing to confirm.
  const canonical = resets
    .map((reset) => [reset.key, reset.action, reset.value ?? null] as const)
    .sort((left, right) => (left[0] < right[0] ? -1 : left[0] > right[0] ? 1 : 0));
  return createHash('sha256').update(JSON.stringify(canonical)).digest('base64url');
}

export function createSettingsPreviewToken(input: {
  readonly key: string;
  readonly actorSubject: string;
  readonly revision: bigint;
  readonly resets: readonly Omit<SettingDependentReset, 'causedBy'>[];
}): string {
  const payload: SerializedPreviewToken = {
    v: settingsPreviewTokenVersion,
    k: input.key,
    a: input.actorSubject,
    r: input.revision.toString(),
    h: computeSettingsResetDigest(input.resets),
  };
  const encoded = Buffer.from(JSON.stringify(payload), 'utf8').toString('base64url');
  if (encoded.length > settingsPreviewTokenMaxLength) {
    throw createPreviewInvalid('token_too_long');
  }
  return encoded;
}

/**
 * Parses a token. A malformed one is a **client error**, not a stale preview: the
 * request never described a plan this server can compare against, and answering
 * "someone changed it" would be a guess.
 */
export function readSettingsPreviewToken(raw: string): SettingsPreviewToken {
  if (raw.length === 0 || raw.length > settingsPreviewTokenMaxLength) {
    throw createPreviewInvalid('token_length');
  }
  if (!tokenPattern.test(raw)) {
    throw createPreviewInvalid('token_charset');
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(Buffer.from(raw, 'base64url').toString('utf8'));
  } catch {
    throw createPreviewInvalid('token_json');
  }
  if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw createPreviewInvalid('token_shape');
  }
  const candidate = parsed as Partial<SerializedPreviewToken>;
  if (candidate.v !== settingsPreviewTokenVersion) {
    throw createPreviewInvalid('token_version');
  }
  if (
    typeof candidate.k !== 'string' ||
    candidate.k.length === 0 ||
    typeof candidate.a !== 'string' ||
    candidate.a.length === 0 ||
    typeof candidate.r !== 'string' ||
    !/^[0-9]{1,20}$/u.test(candidate.r) ||
    typeof candidate.h !== 'string' ||
    candidate.h.length === 0
  ) {
    throw createPreviewInvalid('token_fields');
  }
  return {
    version: candidate.v,
    key: candidate.k,
    actorSubject: candidate.a,
    revision: BigInt(candidate.r),
    digest: candidate.h,
  };
}

/**
 * `409` when the preview no longer describes what would happen. Nothing is
 * written — the check runs before the first row, inside the transaction that holds
 * the configuration lock.
 */
export function assertSettingsPreviewCurrent(input: {
  readonly token: SettingsPreviewToken;
  readonly actorSubject: string | null;
  readonly currentRevision: bigint;
  readonly resets: readonly Omit<SettingDependentReset, 'causedBy'>[];
}): void {
  if (input.actorSubject !== input.token.actorSubject) {
    throw createPreviewInvalid('actor_mismatch');
  }
  if (input.currentRevision !== input.token.revision) {
    throw new SettingsError(
      'The configuration changed after this preview was read; nothing was saved',
      settingsErrorCodes.previewStale,
      {
        reason: 'revision_changed',
        expectedRevision: Number(input.token.revision),
        actualRevision: Number(input.currentRevision),
        retryable: true,
      },
    );
  }
  if (computeSettingsResetDigest(input.resets) !== input.token.digest) {
    throw new SettingsError(
      'The dependents this save would reset are not the ones that were previewed; nothing was saved',
      settingsErrorCodes.previewStale,
      { reason: 'plan_changed', key: input.token.key, retryable: true },
    );
  }
}

export function createPreviewInvalid(reason: string): SettingsError {
  return new SettingsError(
    `The settings preview token is not usable: ${reason}`,
    settingsErrorCodes.previewInvalid,
    { reason },
  );
}

/** The token must belong to a key this request actually writes. */
export function assertPreviewTokenCoversKey(
  token: SettingsPreviewToken,
  keys: ReadonlySet<string>,
): void {
  if (!keys.has(token.key)) {
    throw createPreviewInvalid('key_mismatch');
  }
}
