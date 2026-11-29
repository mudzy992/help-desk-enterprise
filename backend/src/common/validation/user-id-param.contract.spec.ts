import { BadRequestException, ParseUUIDPipe } from '@nestjs/common';
import { ROUTE_ARGS_METADATA } from '@nestjs/common/constants';
import { NotificationPreferencesController } from '../../modules/notifications/preferences/notification-preferences.controller';
import { UserSecurityController } from '../../modules/users/user-security.controller';
import { CuidParamPipe } from './cuid-param.pipe';

jest.mock('../prisma/prisma.service', () => ({ PrismaService: class PrismaService {} }));

/**
 * W2.45 (`BA-users-07`): the route param contract has to match what the schema
 * generates, and it has to be the **same** contract on every route that takes a
 * user id.
 *
 * `User.id` is `@default(cuid())`, while `/users/:userId/security`,
 * `/users/:userId/sessions/revoke-all`, `/users/:userId/mfa/reset` and both
 * notification-preference routes parsed the param as a UUID. Every id the API
 * itself returned therefore answered `400` on exactly those routes — the guard and
 * the ownership check never ran.
 *
 * The assertions read the pipe Nest will actually execute (its route-arg metadata)
 * instead of the source text, so re-introducing a UUID parser on any of these
 * routes fails here.
 */
const realCuid = 'ckq9w2e3r0000qzrmn831i7rn';

type RouteArg = {
  readonly index: number;
  readonly data?: unknown;
  readonly pipes?: readonly object[];
};

function pipesForUserId(
  controller: object,
  handler: (...args: never[]) => unknown,
): readonly object[] {
  const metadata =
    (Reflect.getMetadata(ROUTE_ARGS_METADATA, controller.constructor, handler.name) as
      | Record<string, RouteArg>
      | undefined) ?? {};
  const entry = Object.values(metadata).find((candidate) => candidate.data === 'userId');
  return entry?.pipes ?? [];
}

describe('user id route parameter contract (W2.45)', () => {
  const routes: readonly [string, object, (...args: never[]) => unknown][] = [
    [
      'GET /users/:userId/security',
      UserSecurityController.prototype,
      UserSecurityController.prototype.security as unknown as (...args: never[]) => unknown,
    ],
    [
      'POST /users/:userId/sessions/revoke-all',
      UserSecurityController.prototype,
      UserSecurityController.prototype.revokeAll as unknown as (...args: never[]) => unknown,
    ],
    [
      'POST /users/:userId/mfa/reset',
      UserSecurityController.prototype,
      UserSecurityController.prototype.resetMfa as unknown as (...args: never[]) => unknown,
    ],
    [
      'GET /users/:userId/notification-preferences',
      NotificationPreferencesController.prototype,
      NotificationPreferencesController.prototype
        .summary as unknown as (...args: never[]) => unknown,
    ],
    [
      'DELETE /users/:userId/notification-preferences',
      NotificationPreferencesController.prototype,
      NotificationPreferencesController.prototype
        .resetForUser as unknown as (...args: never[]) => unknown,
    ],
  ];

  it.each(routes)('%s parses the user id as a bounded cuid, not a UUID', (_label, controller, handler) => {
    const pipes = pipesForUserId(controller, handler);

    expect(pipes.some((pipe) => pipe instanceof CuidParamPipe)).toBe(true);
    expect(pipes.some((pipe) => pipe instanceof ParseUUIDPipe)).toBe(false);
  });

  it('shows why the previous validator could never pass: a cuid is not a UUID', async () => {
    await expect(
      new ParseUUIDPipe().transform(realCuid, { type: 'param', data: 'userId' }),
    ).rejects.toBeInstanceOf(BadRequestException);
  });

  it('accepts the id the API itself returns', () => {
    expect(new CuidParamPipe('userId').transform(realCuid)).toBe(realCuid);
  });

  it('refuses malformed and oversized ids with the stable INVALID_ID answer', () => {
    const pipe = new CuidParamPipe('userId');
    const malformed = [
      '3f2504e0-4f89-11d3-9a0c-0305e82c3301',
      'user-1',
      'CKQ9W2E3R0000QZRMN831I7RN',
      `c${'a'.repeat(40)}`,
      '',
    ];

    for (const value of malformed) {
      expect(() => pipe.transform(value)).toThrow(BadRequestException);
    }
    try {
      pipe.transform('user-1');
    } catch (error) {
      expect((error as BadRequestException).getResponse()).toMatchObject({
        code: 'INVALID_ID',
      });
    }
  });
});
