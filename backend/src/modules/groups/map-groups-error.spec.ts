import { ConflictException } from '@nestjs/common';
import { toStandardErrorResponse } from '../../common/request-context/format-error-response';
import { GroupsError } from './groups.error';
import { mapGroupsError } from './map-groups-error';

/**
 * W2.41 (`BA-groups-06`) — regresija koja je prošla kroz zeleni unit sloj.
 *
 * `mapGroupsError` je `details` rasprostirao **na vrh** tijela greške. Unit testovi
 * čitaju `exception.getResponse()`, pa su vidjeli `reason` i `flag`, ali
 * `formatErrorResponse` na žici propušta samo `{ code, message, details, requestId }`
 * — pa je klijent dobijao `code` bez razloga. Uhvatio ga je E2E spec 38
 * (`USER_NOT_ELIGIBLE` bez `reason`), ne unit test.
 *
 * Zato ovi testovi gledaju **standardizovano tijelo**, ne `getResponse()`.
 */
const wire = (error: GroupsError) => toStandardErrorResponse(mapGroupsError(error), 'req-1');

describe('mapGroupsError wire shape (W2.41)', () => {
  it('keeps USER_NOT_ELIGIBLE reason inside details, where the wire keeps it', () => {
    const body = wire(
      new GroupsError('USER_NOT_ELIGIBLE', 'USER_NOT_ELIGIBLE', [], { reason: 'inactive' }),
    );
    expect(body).toMatchObject({
      code: 'USER_NOT_ELIGIBLE',
      details: { reason: 'inactive' },
    });
  });

  it('keeps FLAG_IN_USE flag and blockers inside details', () => {
    const body = wire(
      new GroupsError('FLAG_IN_USE', 'FLAG_IN_USE', [{ kind: 'openProblems', count: 2 }], {
        flag: 'problem',
      }),
    );
    expect(body).toMatchObject({
      code: 'FLAG_IN_USE',
      details: {
        flag: 'problem',
        blockers: [{ kind: 'openProblems', count: 2 }],
      },
    });
  });

  it('keeps the delete blockers in details, like organizational units do', () => {
    const body = wire(
      new GroupsError('HAS_DEPENDENCIES', 'HAS_DEPENDENCIES', [
        { kind: 'activeTickets', count: 3 },
      ]),
    );
    expect(body).toMatchObject({
      code: 'HAS_DEPENDENCIES',
      details: { blockers: [{ kind: 'activeTickets', count: 3 }] },
    });
  });

  it('still answers 409 for both flags and dependencies', () => {
    expect(
      mapGroupsError(new GroupsError('FLAG_IN_USE')).getStatus(),
    ).toBe(409);
    expect(mapGroupsError(new GroupsError('HAS_DEPENDENCIES'))).toBeInstanceOf(ConflictException);
  });

  it('sends an empty details object rather than dropping the field', () => {
    const body = wire(new GroupsError('MEMBER_ALREADY_EXISTS'));
    expect(body.details).toEqual({});
  });
});
