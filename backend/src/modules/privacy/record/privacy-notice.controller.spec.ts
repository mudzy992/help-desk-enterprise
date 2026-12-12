import { NotFoundException } from '@nestjs/common';

import { PrivacyNoticeController } from './privacy-notice.controller';
import {
  buildNoticeCacheHeaders,
  ifNoneMatchMatches,
  noticeVersion,
  privacyNoticeCacheControl,
  privacyNoticeVersionHeader,
} from './privacy-notice-cache';
import type { PrivacyNotice } from './privacy-notice';

/**
 * W3.88 (`BA-privacy-13`): the public notice carried `public, max-age=300` and no
 * validator, so a withdrawn text could be served five more minutes by any cache in
 * the path. These tests pin the replacement: an ETag of the bytes actually served,
 * `max-age=0, must-revalidate`, and a 304 only when the cached copy is identical.
 */
const notice = (overrides: Partial<PrivacyNotice> = {}): PrivacyNotice => ({
  locale: 'bs',
  markdown: '# Obavještenje\n\nTekst.',
  draft: false,
  fallbackLocale: false,
  ...overrides,
});

const configuration = (text: string, enabled = true) =>
  ({
    enabled,
    notice: { bs: text, en: '' },
  }) as never;

function controllerWith(text: string, enabled = true) {
  const loader = { load: async () => configuration(text, enabled) };
  const record = { build: async () => ({}) };
  return new PrivacyNoticeController(loader as never, record as never);
}

type Captured = { statusCode: number; headers: Record<string, string> };

function fakeResponse(): { response: Captured & { status(c: number): unknown; setHeader(n: string, v: string): unknown }; } {
  const captured: Captured = { statusCode: 200, headers: {} };
  return {
    response: {
      ...captured,
      get statusCode() {
        return captured.statusCode;
      },
      get headers() {
        return captured.headers;
      },
      status(code: number) {
        captured.statusCode = code;
        return this;
      },
      setHeader(name: string, value: string) {
        captured.headers[name] = value;
        return this;
      },
    } as never,
  };
}

describe('public privacy notice cache (W3.88)', () => {
  it('answers 200 with a validator, a version and a revalidating policy', async () => {
    const controller = controllerWith('Tekst obavještenja.');
    const { response } = fakeResponse();
    const body = await controller.notice(undefined, undefined, response);

    expect(body?.markdown).toBe('Tekst obavještenja.');
    expect(response.headers['Cache-Control']).toBe(privacyNoticeCacheControl);
    // Never a blind five-minute window again.
    expect(response.headers['Cache-Control']).not.toContain('max-age=300');
    expect(response.headers['ETag']).toMatch(/^"pn-[0-9a-f]{16}"$/);
    expect(response.headers[privacyNoticeVersionHeader]).toBe(noticeVersion(body as PrivacyNotice));
    expect(response.statusCode).toBe(200);
  });

  it('answers 304 with the same headers when the client already has it', async () => {
    const controller = controllerWith('Tekst obavještenja.');
    const first = fakeResponse();
    const body = await controller.notice(undefined, undefined, first.response);

    const second = fakeResponse();
    const revalidated = await controller.notice(undefined, first.response.headers['ETag'], second.response);

    expect(revalidated).toBeUndefined();
    expect(second.response.statusCode).toBe(304);
    // A 304 still has to say which version it validates, or the next hop loses it.
    expect(second.response.headers['ETag']).toBe(first.response.headers['ETag']);
    expect(second.response.headers[privacyNoticeVersionHeader]).toBe(body?.markdown === undefined ? undefined : noticeVersion(body as PrivacyNotice));
    expect(second.response.headers['Cache-Control']).toBe(privacyNoticeCacheControl);
  });

  it('serves the new text as soon as it changes - a withdrawal is not five minutes late', async () => {
    const before = fakeResponse();
    await controllerWith('Stari tekst.').notice(undefined, undefined, before.response);

    const after = fakeResponse();
    // The visitor's browser sends the ETag it holds; the text has since been replaced.
    const body = await controllerWith('Povučen tekst.').notice(undefined, before.response.headers['ETag'], after.response);

    expect(body?.markdown).toBe('Povučen tekst.');
    expect(after.response.statusCode).toBe(200);
    expect(after.response.headers['ETag']).not.toBe(before.response.headers['ETag']);
  });

  it('rejects a stale validator for a different locale, because the bytes differ', async () => {
    const bosnian = fakeResponse();
    await controllerWith('Tekst.').notice('bs', undefined, bosnian.response);
    const english = fakeResponse();
    // Same stored text, other locale: the representation is not the same one.
    await controllerWith('Tekst.').notice('en', bosnian.response.headers['ETag'], english.response);
    expect(english.response.statusCode).toBe(200);
  });

  it('keeps the 404 for a disabled module and sets no cache headers', async () => {
    const controller = controllerWith('', false);
    const { response } = fakeResponse();
    await expect(controller.notice(undefined, undefined, response)).rejects.toBeInstanceOf(NotFoundException);
    expect(response.headers['ETag']).toBeUndefined();
  });
});

describe('notice validators (W3.88)', () => {
  it('is a digest of the served bytes, not a timestamp', () => {
    const one = noticeVersion(notice());
    expect(one).toMatch(/^[0-9a-f]{16}$/);
    expect(noticeVersion(notice())).toBe(one);
    // A "no change" save must not invalidate every cache, so nothing here is time-based.
    expect(Number.isNaN(Number(one))).toBe(true);
  });

  it('changes when the text, the locale or the draft/fallback state changes', () => {
    const base = noticeVersion(notice());
    expect(noticeVersion(notice({ markdown: '# Drugačije' }))).not.toBe(base);
    expect(noticeVersion(notice({ locale: 'en' }))).not.toBe(base);
    expect(noticeVersion(notice({ draft: true }))).not.toBe(base);
    expect(noticeVersion(notice({ fallbackLocale: true }))).not.toBe(base);
  });

  it('matches If-None-Match the way a cache does: list, weak prefix and star', () => {
    const { etag } = buildNoticeCacheHeaders(notice());
    expect(ifNoneMatchMatches(etag, etag)).toBe(true);
    expect(ifNoneMatchMatches(`"other", ${etag}`, etag)).toBe(true);
    expect(ifNoneMatchMatches(`W/${etag}`, etag)).toBe(true);
    expect(ifNoneMatchMatches('*', etag)).toBe(true);
    expect(ifNoneMatchMatches('"other"', etag)).toBe(false);
    expect(ifNoneMatchMatches(undefined, etag)).toBe(false);
    expect(ifNoneMatchMatches('   ', etag)).toBe(false);
  });

  it('a strong, quoted ETag - not a weak marker a proxy may ignore', () => {
    const { etag, cacheControl } = buildNoticeCacheHeaders(notice());
    expect(etag.startsWith('"')).toBe(true);
    expect(etag.startsWith('W/')).toBe(false);
    expect(cacheControl).toContain('must-revalidate');
    expect(cacheControl).toContain('max-age=0');
  });
});
