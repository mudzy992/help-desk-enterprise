import { RequestMethod } from '@nestjs/common';
import { METHOD_METADATA, PATH_METADATA } from '@nestjs/common/constants';
import { TeamsInboundController } from '../../modules/teams/teams-inbound.controller';
import { signedJsonWebhookPath } from './selective-raw-body-parser';

describe('selective raw-body parser route contract (W1.18)', () => {
  it('tracks the actual signed Teams controller path and POST method', () => {
    const controllerPath = Reflect.getMetadata(PATH_METADATA, TeamsInboundController);
    const handlerPath = Reflect.getMetadata(
      PATH_METADATA,
      TeamsInboundController.prototype.messages,
    );
    const method = Reflect.getMetadata(
      METHOD_METADATA,
      TeamsInboundController.prototype.messages,
    );

    expect(method).toBe(RequestMethod.POST);
    expect(`/${controllerPath}/${handlerPath}`).toBe(signedJsonWebhookPath);
  });
});
