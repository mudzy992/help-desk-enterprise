import { SettingsError, settingsErrorCodes } from './settings.error';

/**
 * W3.59 (`BA-settings-09`): the registry read did not say *which* version of the
 * configuration it described, so a client had nothing to send back and the last
 * writer silently won. The ETag is that missing statement.
 *
 * The value is weak (`W/`): two responses with the same revision are
 * interchangeable for the purpose of "did the configuration move?", and the
 * revision — not the byte-level body — is what this API guarantees.
 */
export function formatSettingsEtag(revision: bigint): string {
  return `W/"settings-${revision.toString()}"`;
}

/**
 * Reads an `If-Match` header. `*` means "any current version" (RFC 9110), which is
 * a caller saying explicitly that it does not care about a concurrent change —
 * the old behaviour, now stated instead of assumed. Anything else has to be an
 * ETag this API issues; a value it cannot read is refused rather than ignored,
 * because ignoring it would turn a broken precondition into last-write-wins.
 */
export function readSettingsIfMatch(header: string): bigint | null {
  const trimmed = header.trim();
  if (trimmed === '') return null;
  if (trimmed === '*') return null;
  const match = /^(?:W\/)?"(?:settings-)?([0-9]{1,20})"$/u.exec(trimmed);
  if (match === null) {
    throw new SettingsError(
      `If-Match is not a settings ETag: ${trimmed.slice(0, 64)}`,
      settingsErrorCodes.preconditionInvalid,
      { header: 'If-Match', expected: 'W/"settings-<revision>"' },
    );
  }
  return BigInt(match[1]!);
}

/**
 * The body field and the header say the same thing in two ways. The header wins
 * (it is the HTTP mechanism, and a proxy can set it without touching the body);
 * when both are present and disagree, the request is ambiguous and is refused
 * instead of silently picking one.
 */
export function resolveExpectedRevision(input: {
  readonly ifMatch: string | undefined;
  readonly bodyExpectedRevision: number | undefined;
}): bigint | undefined {
  const fromHeader = input.ifMatch === undefined ? null : readSettingsIfMatch(input.ifMatch);
  const fromBody =
    input.bodyExpectedRevision === undefined
      ? undefined
      : BigInt(input.bodyExpectedRevision);
  if (fromHeader !== null && fromBody !== undefined && fromHeader !== fromBody) {
    throw new SettingsError(
      `If-Match ${formatSettingsEtag(fromHeader)} and expectedRevision ${fromBody.toString()} disagree`,
      settingsErrorCodes.preconditionInvalid,
      { header: formatSettingsEtag(fromHeader), body: fromBody.toString() },
    );
  }
  return fromHeader ?? fromBody;
}
