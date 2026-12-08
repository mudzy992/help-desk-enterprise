import {
  asSecurityAuditWebhookTickError,
  classifySecurityAuditWebhookTickError,
  SecurityAuditWebhookTickError,
  securityAuditWebhookTickErrorCodes,
} from './security-audit-webhook.tick-error';

/*
  W3.44 (`BA-security-audit-webhook-06`): the classification is what makes the
  log line, the state row and the alarm name the same failure, so it is pinned
  on its own rather than only through the delivery.
*/

describe('audit webhook tick error codes (W3.44)', () => {
  it('keeps a code that was already assigned', () => {
    const error = new SecurityAuditWebhookTickError(securityAuditWebhookTickErrorCodes.settings);
    expect(classifySecurityAuditWebhookTickError(error)).toBe(
      securityAuditWebhookTickErrorCodes.settings,
    );
  });

  it('reads a Prisma failure as a state-database failure', () => {
    const known = Object.assign(new Error('boom'), { name: 'PrismaClientKnownRequestError', code: 'P2024' });
    const init = Object.assign(new Error('cannot reach'), { name: 'PrismaClientInitializationError' });
    expect(classifySecurityAuditWebhookTickError(known)).toBe(
      securityAuditWebhookTickErrorCodes.stateDatabase,
    );
    expect(classifySecurityAuditWebhookTickError(init)).toBe(
      securityAuditWebhookTickErrorCodes.stateDatabase,
    );
  });

  it('reads a bare Prisma code as a state-database failure', () => {
    expect(classifySecurityAuditWebhookTickError({ code: 'P1001' })).toBe(
      securityAuditWebhookTickErrorCodes.stateDatabase,
    );
    // A random four-digit code is not a Prisma one.
    expect(classifySecurityAuditWebhookTickError({ code: 'E1001' })).toBe(
      securityAuditWebhookTickErrorCodes.unexpected,
    );
  });

  it('treats anything else as a bug, not an outage', () => {
    expect(classifySecurityAuditWebhookTickError(new TypeError('undefined is not a function'))).toBe(
      securityAuditWebhookTickErrorCodes.unexpected,
    );
    expect(classifySecurityAuditWebhookTickError('a string')).toBe(
      securityAuditWebhookTickErrorCodes.unexpected,
    );
    expect(classifySecurityAuditWebhookTickError(null)).toBe(
      securityAuditWebhookTickErrorCodes.unexpected,
    );
  });

  it('wraps once and keeps the original error as the cause', () => {
    const original = new Error('settings down');
    const wrapped = asSecurityAuditWebhookTickError(original);
    expect(wrapped.code).toBe(securityAuditWebhookTickErrorCodes.unexpected);
    expect(wrapped.cause).toBe(original);
    expect(asSecurityAuditWebhookTickError(wrapped)).toBe(wrapped);
  });
});
