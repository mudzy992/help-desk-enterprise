jest.mock('../../common/prisma/prisma.service', () => ({
  PrismaService: class PrismaService {},
}));

import { ConflictException, NotFoundException } from '@nestjs/common';
import {
  groupFallbackIndex,
  groupKeyIndex,
  groupMemberUniqueIndex,
  isGroupFallbackConflict,
  isGroupKeyConflict,
  isGroupMemberConflict,
  translateGroupPrismaError,
} from './prisma-group-error';
import { mapGroupsError } from './map-groups-error';

/** Prisma greška oblika koji stiže iz `@prisma/client` (pg adapter). */
const prismaError = (code: string, meta: Record<string, unknown>, message = 'failed') =>
  Object.assign(new Error(message), { code, meta });

/**
 * W2.41 (`BA-groups-06`): the module loses three read-before-write races. These
 * tests pin down **which** index maps to which domain code — and, just as
 * important, that an unknown unique conflict is *not* translated.
 */
describe('translateGroupPrismaError (W2.41)', () => {
  it('maps the group key index to DUPLICATE_KEY', () => {
    const translated = translateGroupPrismaError(
      prismaError('P2002', { target: ['key'] }, 'Unique constraint failed on the fields: (`key`)'),
    );
    expect(translated?.code).toBe('DUPLICATE_KEY');
  });

  it('maps the same conflict when the adapter reports the index name', () => {
    expect(
      translateGroupPrismaError(
        prismaError(
          'P2002',
          { modelName: 'Group' },
          `Unique constraint failed on the constraint: \`${groupKeyIndex}\``,
        ),
      )?.code,
    ).toBe('DUPLICATE_KEY');
    expect(isGroupKeyConflict({ code: '23505', constraint: groupKeyIndex })).toBe(true);
  });

  it('maps a duplicate membership to MEMBER_ALREADY_EXISTS', () => {
    const translated = translateGroupPrismaError(
      prismaError('P2002', {
        target: ['groupId', 'userId'],
        modelName: 'GroupMember',
      }),
    );
    expect(translated?.code).toBe('MEMBER_ALREADY_EXISTS');
    expect(isGroupMemberConflict({ code: 'P2002', constraint: groupMemberUniqueIndex })).toBe(true);
  });

  it('does not confuse the membership index with the group key index', () => {
    const error = prismaError('P2002', { target: ['groupId', 'userId'] });
    expect(isGroupKeyConflict(error)).toBe(false);
    expect(isGroupMemberConflict(error)).toBe(true);
  });

  it('maps the fallback partial index to FALLBACK_CONFLICT, not to DUPLICATE_KEY', () => {
    const translated = translateGroupPrismaError(
      prismaError('P2002', { target: ['organizationalUnitId'] }, `Unique constraint failed on the constraint: \`${groupFallbackIndex}\``),
    );
    expect(translated?.code).toBe('FALLBACK_CONFLICT');
    expect(isGroupFallbackConflict({ code: 'P2002', meta: { target: ['organizationalUnitId'] } })).toBe(false);
  });

  it('maps P2025 by model: GroupMember is a missing membership, Group is a missing group', () => {
    expect(translateGroupPrismaError(prismaError('P2025', { modelName: 'GroupMember' }))?.code).toBe(
      'MEMBER_NOT_FOUND',
    );
    expect(translateGroupPrismaError(prismaError('P2025', { modelName: 'Group' }))?.code).toBe('NOT_FOUND');
  });

  it('leaves an unknown unique conflict untranslated on purpose', () => {
    // „Ne mapirati sve P2002 generički“: an unrelated index must stay a 500 so a
    // real bug is never disguised as „already exists“.
    expect(
      translateGroupPrismaError(
        prismaError('P2002', { target: ['email'] }, 'Unique constraint failed on the fields: (`email`)'),
      ),
    ).toBeNull();
    expect(translateGroupPrismaError(prismaError('P2025', { modelName: 'User' }))).toBeNull();
    expect(translateGroupPrismaError(new Error('not a prisma error'))).toBeNull();
    expect(translateGroupPrismaError(null)).toBeNull();
  });
});

describe('mapGroupsError with Prisma conflicts (W2.41)', () => {
  it('turns a lost group-key race into 409 DUPLICATE_KEY', () => {
    const mapped = mapGroupsError(prismaError('P2002', { target: ['key'] }));
    expect(mapped).toBeInstanceOf(ConflictException);
    expect(mapped.getResponse()).toMatchObject({ code: 'DUPLICATE_KEY' });
  });

  it('turns a lost membership-add race into 409 MEMBER_ALREADY_EXISTS', () => {
    const mapped = mapGroupsError(prismaError('P2002', { target: ['groupId', 'userId'] }));
    expect(mapped.getStatus()).toBe(409);
    expect(mapped.getResponse()).toMatchObject({ code: 'MEMBER_ALREADY_EXISTS' });
  });

  it('turns a concurrently deleted membership into 404 MEMBER_NOT_FOUND', () => {
    const mapped = mapGroupsError(prismaError('P2025', { modelName: 'GroupMember' }));
    expect(mapped).toBeInstanceOf(NotFoundException);
    expect(mapped.getResponse()).toMatchObject({ code: 'MEMBER_NOT_FOUND' });
  });

  it('still rethrows an error it cannot explain', () => {
    const unknown = prismaError('P2002', { target: ['email'] });
    expect(() => mapGroupsError(unknown)).toThrow(unknown);
  });
});
