import { serializeSupportBundleRecentLogLine } from './serialize-support-bundle-recent-log';
import type { RecentRequestLogEntry } from '../../common/request-context/recent-request-log.types';

describe('serializeSupportBundleRecentLogLine (W9.17, BA-obs-03)', () => {
  it('redacts recent request, context, and message canaries before JSONL serialization', () => {
    const entry: RecentRequestLogEntry = {
      timestamp: '2026-12-26T12:00:00.000Z',
      level: 'error',
      context: 'SupportBundle customer=recent-user@example.test',
      message: JSON.stringify({
        path: '/tickets',
        email: 'recent-user@example.test',
        phoneNumber: '+387 61 123 456',
        password: 'bundle-recent-password-canary',
        responseBody: { text: 'bundle-recent-body-canary' },
        status: 502,
      }),
      requestId: 'recent-request@example.test',
    };

    const line = serializeSupportBundleRecentLogLine(entry);
    const serialized = JSON.parse(line) as RecentRequestLogEntry;

    expect(line.endsWith('\n')).toBe(true);
    expect(serialized.timestamp).toBe(entry.timestamp);
    expect(serialized.level).toBe('error');
    expect(serialized.message).toContain('"status":502');
    expect(serialized.context).not.toContain('recent-user@example.test');
    expect(serialized.requestId).toBe('[redacted]');
    expect(serialized.requestId).not.toContain('recent-request@example.test');
    for (const canary of [
      'recent-user@example.test',
      '+387 61 123 456',
      'bundle-recent-password-canary',
      'bundle-recent-body-canary',
    ]) {
      expect(line).not.toContain(canary);
    }
    expect(entry.message).toContain('bundle-recent-password-canary');
  });

  it('masks unstructured PII and credentials while retaining safe diagnostic tokens', () => {
    const entry: RecentRequestLogEntry = {
      timestamp: '2026-12-26T12:00:00.000Z',
      level: 'warn',
      context: 'RequestMetrics',
      message:
        'contact customer@example.test phone=+387 61 123 456 Authorization: Bearer bundle-recent-bearer-canary status=502',
      requestId: 'request-123',
    };

    const line = serializeSupportBundleRecentLogLine(entry);

    expect(line).not.toContain('customer@example.test');
    expect(line).not.toContain('+387 61 123 456');
    expect(line).not.toContain('bundle-recent-bearer-canary');
    expect(line).toContain('status=502');
    expect(line).not.toContain('request-123');
    expect(JSON.parse(line).requestId).toBe('[redacted]');
  });

  it('preserves a missing request identifier as null', () => {
    const entry: RecentRequestLogEntry = {
      timestamp: '2026-12-26T12:00:00.000Z',
      level: 'log',
      context: null,
      message: 'routine background maintenance completed',
      requestId: null,
    };

    const line = serializeSupportBundleRecentLogLine(entry);

    expect(JSON.parse(line)).toMatchObject({ context: null, requestId: null });
  });
});
