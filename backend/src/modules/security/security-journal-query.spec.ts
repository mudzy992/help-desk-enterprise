import { BadRequestException, type ExecutionContext } from '@nestjs/common';
import {
  auditCursorMaxLength,
  auditLogActions,
  auditLogListMaxTake,
} from '../audit-log/audit-log.constants';
import {
  isSecurityJournalUrlWithinBudget,
  securityJournalActionMaxLength,
  securityJournalActions,
  securityJournalPath,
  securityJournalQueryMaxLength,
  securityJournalRequestMaxLength,
} from './security-journal-query';
import { SecurityJournalQueryGuard } from './security-journal-query.guard';

/*
  W2.52 (`BA-security-08`): "oversized/malformed values give 400 before the repository call".

  The DTO bounds each field. This spec is about the two things a field bound cannot express:

    * the **catalogue** — `action` is a member of the registered `auth.*` set, not a string that
      happens to start with `auth.`;
    * the **whole request** — the guard rejects a URL that cannot fit the field bounds before the
      validation pipe parses it, so the refusal happens before any query is composed.
*/

const worstCaseUserId = `c${'0'.repeat(24)}`;

describe('security journal query contract', () => {
  it('accepts exactly the registered auth actions and nothing else', () => {
    const registered = Object.values(auditLogActions)
      .filter((action) => action.startsWith('auth.'))
      .sort();

    expect([...securityJournalActions]).toEqual(registered);
    expect(new Set(securityJournalActions).size).toBe(securityJournalActions.length);
    expect(securityJournalActions).toEqual([...securityJournalActions].sort());
    // The bound is the vocabulary's own longest entry, not an arbitrary 128.
    expect(securityJournalActionMaxLength).toBe(
      securityJournalActions.reduce((longest, action) => Math.max(longest, action.length), 0),
    );
  });

  it('derives the URL budget from the field bounds', () => {
    // '?take=' (6) + 3 digits + cursor/action/userId keys and values.
    const expectedQueryBudget =
      1 + 5 + String(auditLogListMaxTake).length +
      (8 + auditCursorMaxLength) +
      (8 + securityJournalActionMaxLength) +
      (8 + 29);
    expect(securityJournalQueryMaxLength).toBe(expectedQueryBudget);
    expect(securityJournalRequestMaxLength).toBe(securityJournalPath.length + expectedQueryBudget);
  });

  it('accepts the largest legitimate query and refuses one character more', () => {
    const longestAction = securityJournalActions.reduce((longest, action) =>
      action.length > longest.length ? action : longest,
    );
    const url =
      `${securityJournalPath}?take=${auditLogListMaxTake}` +
      `&cursor=${'a'.repeat(auditCursorMaxLength)}` +
      `&action=${longestAction}` +
      `&userId=${worstCaseUserId}`;

    // A cuid is 25 characters, so the budget's `userId` allowance (29) is the only slack left.
    const slack = 29 - worstCaseUserId.length;
    expect(isSecurityJournalUrlWithinBudget(url)).toBe(true);
    expect(isSecurityJournalUrlWithinBudget(`${url}${'a'.repeat(slack)}`)).toBe(true);
    expect(isSecurityJournalUrlWithinBudget(`${url}${'a'.repeat(slack + 1)}`)).toBe(false);
    // Padding a single parameter is enough to cross the budget.
    expect(
      isSecurityJournalUrlWithinBudget(
        `${securityJournalPath}?action=${longestAction}${'a'.repeat(securityJournalQueryMaxLength)}`,
      ),
    ).toBe(false);
  });

  it('refuses a query that does not belong to the journal path', () => {
    expect(isSecurityJournalUrlWithinBudget(`${securityJournalPath}?take=50`)).toBe(true);
    // A different path cannot borrow the journal's budget.
    expect(isSecurityJournalUrlWithinBudget(`/audit-logs?cursor=${'a'.repeat(400)}`)).toBe(false);
  });
});

describe('SecurityJournalQueryGuard', () => {
  function contextFor(url: string): ExecutionContext {
    return {
      switchToHttp: () => ({ getRequest: () => ({ originalUrl: url }) }),
    } as unknown as ExecutionContext;
  }

  const guard = new SecurityJournalQueryGuard();

  it('lets a request inside the budget through', () => {
    expect(guard.canActivate(contextFor(`${securityJournalPath}?take=50`))).toBe(true);
    expect(guard.canActivate(contextFor(securityJournalPath))).toBe(true);
  });

  it('refuses an oversized query with a 400 and the audit code, before any parsing', () => {
    const url = `${securityJournalPath}?take=50&cursor=${'a'.repeat(auditCursorMaxLength + 100)}`;

    let thrown: unknown;
    try {
      guard.canActivate(contextFor(url));
    } catch (error) {
      thrown = error;
    }

    expect(thrown).toBeInstanceOf(BadRequestException);
    const exception = thrown as BadRequestException;
    expect(exception.getStatus()).toBe(400);
    expect(exception.getResponse()).toMatchObject({ code: 'AUDIT_INVALID_QUERY' });
  });

  it('falls back to `url` when the adapter did not expose `originalUrl`', () => {
    const context = {
      switchToHttp: () => ({ getRequest: () => ({ url: `${securityJournalPath}?take=50` }) }),
    } as unknown as ExecutionContext;

    expect(guard.canActivate(context)).toBe(true);
  });
});
