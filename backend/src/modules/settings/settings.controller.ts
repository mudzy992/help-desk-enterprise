import { ReadSettingDependentsQueryDto } from './dto/read-setting-dependents.dto';
import { UpdateSettingsBatchDto } from './dto/update-settings-batch.dto';
import {
  Body,
  Controller,
  Get,
  Put,
  Query,
  Req,
  UseGuards,
  UsePipes,
  ValidationPipe,
} from '@nestjs/common';
import { SessionAuthenticationGuard } from '../authentication/session-authentication.guard';
import type { AuthenticatedHttpRequest } from '../authentication/authenticated-request';
import { permissionKeys } from '../authorization/authorization.constants';
import { RequirePermissions } from '../authorization/require-permissions.decorator';
import { RoleGuard } from '../authorization/role.guard';
import { UpdateSettingDto } from './dto/update-setting.dto';
import { mapSettingsError } from './map-settings-error';
import { settingsRevisionNumber } from './settings-revision';
import {
  readEmailChannelSettings,
  type EmailChannelSettingsResponse,
} from './read-email-channel-settings';
import { readSettingsAddons } from './read-settings-addons';
import type { InstallAddonsStatus } from '../install/install-addons.types';
import { readSettingsActorUserId } from './read-settings-actor-user-id';
import { SettingsService } from './settings.service';
import type { SettingDependentReset } from './plan-dependent-resets';
import type { SettingRegistryEntry } from './settings.types';

@Controller('settings')
@UseGuards(SessionAuthenticationGuard, RoleGuard)
@RequirePermissions(permissionKeys.settingsRead)
@UsePipes(
  new ValidationPipe({
    whitelist: true,
    forbidNonWhitelisted: true,
    transform: true,
  }),
)
export class SettingsController {
  constructor(private readonly settingsService: SettingsService) {}

  @Get()
  async listSettingsRegistry(): Promise<readonly SettingRegistryEntry[]> {
    try {
      return await this.settingsService.listRegistry();
    } catch (error) {
      throw mapSettingsError(error);
    }
  }

  /**
   * Paket 5.3.4 (ispravka): the addon catalogue with the stored values, for the
   * authenticated settings tab. `GET /install/addons` stays default-only after
   * the installation (5.2 M1 #5) and must not be used to render switches.
   *
   * The envelope must stay identical to that route — the frontend parses both
   * with the same `parseAddonCatalogItems` (`{ addons: { smtpEnabled, items } }`).
   */
  @Get('addons')
  async listAddonCatalog(): Promise<InstallAddonsStatus> {
    try {
      return await readSettingsAddons(this.settingsService);
    } catch (error) {
      throw mapSettingsError(error);
    }
  }

  @Get('email-channel')
  async getEmailChannelSettings(): Promise<EmailChannelSettingsResponse> {
    try {
      return await readEmailChannelSettings(this.settingsService);
    } catch (error) {
      throw mapSettingsError(error);
    }
  }

  /**
   * Paket 5.3.3 (D7): what switching this setting off would reset. The modal
   * shows the exact list before the administrator confirms; only dependents that
   * are switched on right now are returned, because only those would change.
   */
  @Get('dependents')
  async listSettingDependents(
    @Query() query: ReadSettingDependentsQueryDto,
  ): Promise<readonly SettingDependentReset[]> {
    try {
      return await this.settingsService.previewDependentResets(query.key);
    } catch (error) {
      throw mapSettingsError(error);
    }
  }

  @Put('batch')
  @RequirePermissions(permissionKeys.settingsWrite)
  async updateSettingsBatch(
    @Body() body: UpdateSettingsBatchDto,
    @Req() request: AuthenticatedHttpRequest,
  ): Promise<UpdateSettingsBatchResponse> {
    try {
      const result = await this.settingsService.applySettingCommands(
        body.entries.map((entry) => ({
          key: entry.key,
          ...(entry.action === undefined ? {} : { action: entry.action }),
          ...(entry.value === undefined ? {} : { value: entry.value }),
        })),
        { reason: body.reason, actorUserId: readSettingsActorUserId(request) },
        {
          resetDependents: body.resetDependents === true,
          ...(body.expectedRevision === undefined
            ? {}
            : { expectedRevision: BigInt(body.expectedRevision) }),
        },
      );
      return toBatchResponse(result);
    } catch (error) {
      throw mapSettingsError(error);
    }
  }

  @Put()
  @RequirePermissions(permissionKeys.settingsWrite)
  async updateSetting(
    @Body() body: UpdateSettingDto,
    @Req() request: AuthenticatedHttpRequest,
  ): Promise<UpdateSettingsBatchResponse> {
    try {
      const result = await this.settingsService.applySettingCommands(
        [
          {
            key: body.key,
            ...(body.action === undefined ? {} : { action: body.action }),
            ...(body.value === undefined ? {} : { value: body.value }),
          },
        ],
        { reason: body.reason, actorUserId: readSettingsActorUserId(request) },
        {
          resetDependents: body.resetDependents === true,
          ...(body.expectedRevision === undefined
            ? {}
            : { expectedRevision: BigInt(body.expectedRevision) }),
        },
      );
      return toBatchResponse(result);
    } catch (error) {
      throw mapSettingsError(error);
    }
  }
}

export type UpdateSettingsBatchResponse = {
  readonly updatedKeys: readonly string[];
  /** W3.56: rows erased by an explicit `clear` (the key fell back to its default). */
  readonly clearedKeys: readonly string[];
  /** W3.56: keys the payload named but asked to leave as they are. */
  readonly unchangedKeys: readonly string[];
  /** Dependents returned to their default, or erased when they have none. */
  readonly resetDependents: readonly SettingDependentReset[];
  /**
   * W3.57 (`BA-settings-07`): the correlation id every change-log row of this
   * commit carries and every realtime event it emitted names. A client can log it
   * next to its own trace id; an operator can find the rows by it.
   */
  readonly requestId: string;
  /**
   * W3.58 (`BA-settings-08`): the logical change id. Equal to the `batchId` on the
   * parent change-log entry and on every per-key entry a dependent reset wrote.
   */
  readonly batchId: string;
  /**
   * W3.26 (`BA-settings-03`): the revision this commit produced, so the same
   * screen can send it back as `expectedRevision` on the next save.
   */
  readonly revision: number;
};

function toBatchResponse(input: {
  readonly updatedKeys: readonly string[];
  readonly clearedKeys: readonly string[];
  readonly unchangedKeys: readonly string[];
  readonly resets: readonly SettingDependentReset[];
  readonly revision: bigint;
  readonly requestId: string;
  readonly batchId: string;
}): UpdateSettingsBatchResponse {
  return {
    updatedKeys: [...input.updatedKeys],
    clearedKeys: [...input.clearedKeys],
    unchangedKeys: [...input.unchangedKeys],
    resetDependents: input.resets.map((reset) => ({ ...reset })),
    revision: settingsRevisionNumber(input.revision),
    requestId: input.requestId,
    batchId: input.batchId,
  };
}
