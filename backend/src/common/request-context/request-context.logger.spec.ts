import { ConsoleLogger } from '@nestjs/common';
import { RecentRequestLogBuffer } from './recent-request-log.buffer';
import { RequestContextLogger } from './request-context.logger';
import { runWithRequestId } from './request-context.storage';

describe('RequestContextLogger', () => {
  afterEach(() => {
    jest.restoreAllMocks();
  });

  it('stores redacted secret and identifying canaries in both recent-log sinks', () => {
    const buffer = new RecentRequestLogBuffer();
    const store = { append: jest.fn() };
    const logger = new RequestContextLogger(buffer, store as never);
    jest.spyOn(ConsoleLogger.prototype, 'log').mockImplementation();
    const canaries = [
      'bundle-bearer-canary',
      'bundle-cookie-canary',
      'bundle-password-canary',
      'customer@example.test',
      'bundle-db-password-canary',
    ];
    const payload = JSON.stringify({
      authorization: 'Bearer bundle-bearer-canary',
      cookie: 'session=bundle-cookie-canary; user=customer@example.test',
      password: 'bundle-password-canary',
      databaseUrl:
        'postgresql://support:bundle-db-password-canary@db.internal/helpdesk',
    });

    logger.log(payload, 'SupportBundleTest');

    const captured = buffer.listSince(new Date(0));
    expect(captured).toHaveLength(1);
    expect(store.append).toHaveBeenCalledWith(captured[0]);
    expect(captured[0]?.message).toContain('[redacted]');
    for (const canary of canaries) {
      expect(captured[0]?.message).not.toContain(canary);
    }
  });

  it('stores the same requestId on the captured log row', () => {
    const buffer = new RecentRequestLogBuffer();
    const logger = new RequestContextLogger(buffer);
    jest.spyOn(ConsoleLogger.prototype, 'log').mockImplementation();
    runWithRequestId('corr-1', () => {
      logger.log('ticket_created', 'TicketsService');
    });
    const captured = buffer.listSince(new Date(0));
    expect(captured).toHaveLength(1);
    expect(captured[0]?.requestId).toBe('corr-1');
    expect(captured[0]?.message).toBe('ticket_created');
  });
});
