import { Controller, Get, Headers, NotFoundException, Query, Res } from '@nestjs/common';
import { PrivacyConfigurationLoader } from '../privacy-configuration.loader';
import { ProcessingRecordService } from './processing-record.service';
import { resolvePrivacyNotice, type PrivacyNotice } from './privacy-notice';
import {
  applyNoticeCacheHeaders,
  buildNoticeCacheHeaders,
  ifNoneMatchMatches,
} from './privacy-notice-cache';

type NoticeResponse = {
  status(code: number): unknown;
  setHeader(name: string, value: string): unknown;
};

/**
 * Paket 2.6 (§8, čl. 15): the privacy notice is public — linked from the
 * login page before anyone signs in. Contains only what the controller
 * publishes anyway (no user data).
 *
 * W3.88 (`BA-privacy-13`): it used to say `public, max-age=300` and nothing else, so
 * a withdrawn text could be served for five more minutes by any cache in the path,
 * with no validator to ask. Now every answer carries an ETag of the bytes it serves
 * and `max-age=0, must-revalidate`, so a cached copy is always revalidated and a
 * change is visible on the next request; unchanged content costs a 304.
 */
@Controller('privacy/notice')
export class PrivacyNoticeController {
  constructor(
    private readonly configurationLoader: PrivacyConfigurationLoader,
    private readonly recordService: ProcessingRecordService,
  ) {}

  @Get()
  async notice(
    @Query('locale') locale: string | undefined,
    @Headers('if-none-match') ifNoneMatch: string | undefined,
    @Res({ passthrough: true }) response: NoticeResponse,
  ): Promise<PrivacyNotice | undefined> {
    const configuration = await this.configurationLoader.load();
    if (!configuration.enabled) throw new NotFoundException({ code: 'PRIVACY_DISABLED', message: 'Not found' });
    const resolved = locale === 'en' ? 'en' : 'bs';
    const notice = await resolvePrivacyNotice(configuration, resolved, () => this.recordService.build(resolved));
    const headers = buildNoticeCacheHeaders(notice);
    applyNoticeCacheHeaders((name, value) => response.setHeader(name, value), headers);
    if (ifNoneMatchMatches(ifNoneMatch, headers.etag)) {
      // The cached copy is still exactly what we would serve: no body, same headers.
      response.status(304);
      return undefined;
    }
    return notice;
  }
}
