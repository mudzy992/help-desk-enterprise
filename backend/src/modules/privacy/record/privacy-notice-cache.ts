/*
  W3.88 (`BA-privacy-13`): a withdrawn notice may not survive five minutes in a cache.

  The public endpoint answered `Cache-Control: public, max-age=300` and nothing
  else: no validator, no version, no way to ask "is this still current?". A
  controller who withdrew or corrected the text had to wait up to five minutes
  before the next visitor saw it — with browsers, proxies and corporate caches each
  holding their own copy, and no way to tell which copy a visitor got.

  The fix is not a shorter `max-age` (any fixed number is a lie about unknown
  caches). It is a **validator**: every response carries an ETag derived from the
  bytes it serves, and `must-revalidate` with `max-age=0` means a cached copy can
  never be used without asking. A change to the text changes the ETag, so the next
  request gets the new text; an unchanged text costs one 304 instead of a body.

  The version is a digest of what is actually served — never a timestamp, because a
  "no change" save would then invalidate every cache for nothing.
*/

import { createHash } from 'node:crypto';

import type { PrivacyNotice } from './privacy-notice';

/**
 * `max-age=0, must-revalidate`: a shared cache may store the answer, but it must
 * ask before it reuses it. `public` stays, because the notice is public and a
 * shared cache that *revalidates* is cheaper than one that always re-downloads.
 */
export const privacyNoticeCacheControl = 'public, max-age=0, must-revalidate';

/** Header that lets the editor and support see which version a visitor got. */
export const privacyNoticeVersionHeader = 'X-Privacy-Notice-Version';

/**
 * A short, stable digest of the served notice. `locale` is part of it, because the
 * same text served under a different language tag is a different representation and
 * must not share a validator.
 */
export function noticeVersion(notice: PrivacyNotice): string {
  return createHash('sha256')
    .update(`${notice.locale}\u0000${notice.draft ? 'draft' : 'saved'}\u0000${notice.fallbackLocale ? 'fallback' : 'own'}\u0000${notice.markdown}`)
    .digest('hex')
    .slice(0, 16);
}

/** A strong ETag: quoted, no `W/` prefix, so a byte-range cache treats it normally. */
export function noticeEtag(version: string): string {
  return `"pn-${version}"`;
}

/**
 * `If-None-Match` comparison, RFC-shaped: a comma-separated list, optional weak
 * prefix, and `*`. An empty or missing header never matches.
 */
export function ifNoneMatchMatches(header: string | undefined, etag: string): boolean {
  const value = (header ?? '').trim();
  if (value.length === 0) return false;
  if (value === '*') return true;
  const strip = (candidate: string) => candidate.trim().replace(/^W\//, '');
  const wanted = strip(etag);
  return value.split(',').some((candidate) => strip(candidate) === wanted);
}

export type NoticeCacheHeaders = {
  readonly cacheControl: string;
  readonly etag: string;
  readonly version: string;
};

export function buildNoticeCacheHeaders(notice: PrivacyNotice): NoticeCacheHeaders {
  const version = noticeVersion(notice);
  return { cacheControl: privacyNoticeCacheControl, etag: noticeEtag(version), version };
}

/** Applied to both the 200 and the 304, so a revalidating client keeps the same version. */
export function applyNoticeCacheHeaders(
  setHeader: (name: string, value: string) => void,
  headers: NoticeCacheHeaders,
): void {
  setHeader('Cache-Control', headers.cacheControl);
  setHeader('ETag', headers.etag);
  setHeader(privacyNoticeVersionHeader, headers.version);
}
