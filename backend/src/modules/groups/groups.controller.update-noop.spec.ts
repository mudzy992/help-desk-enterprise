import { isAdminConfigRequestUnchanged } from '../../common/admin-realtime/admin-config-request-outcome';
import { AUTHENTICATED_PRINCIPAL_REQUEST_KEY } from '../authentication/authenticated-request';
import type { AuthenticatedHttpRequest } from '../authentication/authenticated-request';
import { GroupsController } from './groups.controller';
import type { GroupResponse } from './groups.types';

const group: GroupResponse = {
  id: 'group-1',
  name: 'IT Support',
  key: 'it-support',
  organizationalUnitId: 'ou-1',
  organizationalUnitPath: '/IT',
  isFallback: false,
  isProblemGroup: false,
  isCabGroup: false,
  memberCount: 0,
  members: [],
  createdAt: '2026-01-01T00:00:00.000Z',
  updatedAt: '2026-01-02T00:00:00.000Z',
};

function request(): AuthenticatedHttpRequest {
  return {
    method: 'PATCH',
    headers: { 'x-request-id': 'req-noop' },
    [AUTHENTICATED_PRINCIPAL_REQUEST_KEY]: {
      subjectId: 'admin-1',
      email: 'admin@example.com',
      displayName: 'Admin',
      roleKeys: [],
    } as never,
  } as AuthenticatedHttpRequest;
}

/**
 * W2.62 (`BA-groups-10`): the interceptor publishes after any successful
 * mutation, so the handler is the only place that can say "nothing was written".
 * This pins both halves of that contract at the controller boundary: the marker
 * goes on the request, and the client still receives the current group.
 */
describe('GroupsController.update — no-op signalling (W2.62)', () => {
  function createController(changed: boolean) {
    const update = jest.fn(async () => ({ row: group, changed }));
    const controller = new GroupsController({ update } as never);
    return { controller, update };
  }

  it('marks the request when the service wrote nothing', async () => {
    const { controller } = createController(false);
    const httpRequest = request();

    const response = await controller.update('group-1', { name: 'IT Support' }, httpRequest);

    expect(response).toEqual(group);
    expect(isAdminConfigRequestUnchanged(httpRequest, 'groups')).toBe(true);
  });

  it('leaves the request unmarked when the update wrote something', async () => {
    const { controller } = createController(true);
    const httpRequest = request();

    await controller.update('group-1', { name: 'IT Service Desk' }, httpRequest);

    expect(isAdminConfigRequestUnchanged(httpRequest, 'groups')).toBe(false);
  });

  it('never marks a domain other than groups', async () => {
    const { controller } = createController(false);
    const httpRequest = request();

    await controller.update('group-1', {}, httpRequest);

    expect(isAdminConfigRequestUnchanged(httpRequest, 'routing')).toBe(false);
  });
});
