import { Inject, Injectable, Optional } from '@nestjs/common';
import type Redis from 'ioredis';
import { PrismaService } from '../../common/prisma/prisma.service';
import { redisTokens } from '../../common/redis/redis.tokens';
import { listSettingsRegistry } from './list-settings-registry';
import {
  planDependentResets,
  type SettingDependentReset,
} from './plan-dependent-resets';
import {
  createSettingState,
  toInactiveSettingValue,
} from './setting-state';
import {
  persistSettingValues,
  type PersistSettingValuesOptions,
  type PersistSettingValuesResult,
} from './persist-setting-value';
import { SettingsError, settingsErrorCodes } from './settings.error';
import {
  planSettingWrites,
  type SettingWriteCommand,
  type SettingWritePlan,
} from './settings-write-commands';
import {
  newSettingsBatchId,
  resolveSettingsRequestId,
  toSettingsCorrelationKind,
} from './settings-mutation-correlation';
import { createSettingsPreviewToken } from './settings-preview-token';
import { SETTINGS_REGISTRY } from './settings.registry-token';
import {
  readSettingWithSnapshot,
  rememberSettingValue,
} from './settings-snapshot';
import { SettingsRealtimeHub } from './settings-realtime.hub';
import { readStoredSettingValue } from './settings-secret-storage';
import { isSecurityCriticalSetting } from './settings-critical-keys';
import {
  readCriticalSettingValue,
  rememberCriticalSettingValue,
} from './settings-critical-snapshot';
import {
  publishSettingsRealtime,
  settingsRealtimeInstanceId,
  type SettingsRealtimeMessage,
} from './settings-realtime.bridge';
import { toSettingsRealtimePayload } from './to-settings-realtime-payload';
import {
  getSettingDefaultValue,
  validateSettingValue,
} from './settings-value';
import { settingKeys } from './setting-keys';
import { cacheWorkerHeartbeatStaleSeconds } from './worker-heartbeat-staleness';
import {
  readSettingsRevision,
  settingsRevisionNumber,
} from './settings-revision';
import type {
  SettingDefinition,
  SettingRegistryEntry,
  SettingsMutationInput,
  SettingsRegistry,
  SettingValue,
} from './settings.types';
import type { SettingsUpdatedRealtimePayload } from './settings-realtime.types';

@Injectable()
export class SettingsService {
  constructor(
    @Inject(SETTINGS_REGISTRY) private readonly registry: SettingsRegistry,
    private readonly prisma: PrismaService,
    @Optional() private readonly settingsRealtimeHub?: SettingsRealtimeHub,
    /**
     * W3.25 (`BA-settings-02`): the cross-instance fast path. Optional for the
     * same reason the hub is - tests, scripts and the worker build the service
     * without a Nest container - and absent means "this instance only", never a
     * failed save.
     */
    @Optional() @Inject(redisTokens.client) private readonly redis?: Redis,
  ) {}

  async listRegistry(): Promise<readonly SettingRegistryEntry[]> {
    return listSettingsRegistry(this.prisma, this.registry);
  }

  async getPublicSettings(): Promise<
    Readonly<Record<string, SettingValue | undefined>>
  > {
    return this.collectByVisibility('public');
  }

  async getPrivateSettings(): Promise<
    Readonly<Record<string, SettingValue | undefined>>
  > {
    return this.collectByVisibility('private');
  }

  async getSetting(key: string): Promise<SettingValue | undefined> {
    const definition = this.registry.requireDefinition(key);
    if (definition.visibility === 'secret') {
      throw new SettingsError(
        `Secret setting ${key} must be read via getSecretForInternalUse`,
      );
    }
    return this.resolveValue(definition);
  }

  async getSecretForInternalUse(key: string): Promise<SettingValue | undefined> {
    const definition = this.registry.requireDefinition(key);
    if (definition.visibility !== 'secret') {
      throw new SettingsError(`Setting ${key} is not classified as secret`);
    }
    return this.resolveValue(definition);
  }

  /**
   * W3.26 (`BA-settings-03`): the revision a caller should send back as
   * `expectedRevision`. Read from the database, not from the snapshot cache: a
   * cached number would reintroduce the race it exists to prevent.
   */
  async readRevision(): Promise<bigint> {
    return readSettingsRevision(this.prisma);
  }

  async hasStoredValue(key: string): Promise<boolean> {
    this.registry.requireDefinition(key);
    const stored = await this.prisma.appSetting.findUnique({
      where: { key },
      select: { key: true },
    });
    return stored !== null;
  }

  async setSettingValue(
    key: string,
    value: SettingValue,
    mutation: SettingsMutationInput,
    options: PersistSettingValuesOptions = {},
  ): Promise<PersistSettingValuesResult> {
    return this.applySettingCommands([{ key, value }], mutation, options);
  }

  /**
   * W3.56 (`BA-settings-06`): the single write path for every command shape.
   * `replace` carries a value, `clear` erases the row, `unchanged` is accepted
   * and writes nothing — which is what a read-modify-write client sends for the
   * secrets it did not retype, instead of echoing `[REDACTED]` back as a value.
   */
  async applySettingCommands(
    commands: readonly SettingWriteCommand[],
    mutation: SettingsMutationInput,
    options: PersistSettingValuesOptions = {},
  ): Promise<PersistSettingValuesResult> {
    const plan = planSettingWrites(this.registry, commands);
    /*
      W3.57 (`BA-settings-07`): resolved **once** for the whole operation, before
      the plan is applied, so every row and every realtime event of this call
      carries the same id — and so a no-op call still answers with the id the
      request had. `clear` and dependent resets inherit it, which is what makes
      "one save" a joinable fact in the change log.
    */
    const requestId = resolveSettingsRequestId({
      requestId: mutation.requestId,
      kind: toSettingsCorrelationKind(options.source ?? 'admin'),
    });
    // W3.58 (`BA-settings-08`): resolved here too, so the no-op answer still names
    // the batch a client would see on a real write.
    const batchId = options.batchId ?? newSettingsBatchId();
    if (plan.writes.length === 0 && plan.clears.length === 0) {
      // Nothing to change is a success, not an error: an echo of the registry
      // with every key marked `unchanged` must not fail the screen's save.
      return {
        updatedKeys: [],
        clearedKeys: [],
        unchangedKeys: [...plan.unchanged],
        requestId,
        batchId,
        resets: [],
        revision: await this.readRevision(),
      };
    }
    const result = await persistSettingValues(
      this.prisma,
      this.registry,
      [
        ...plan.writes.map((write) => ({
          definition: write.definition,
          value: write.value,
        })),
        ...plan.clears.map((clear) => ({
          definition: clear.definition,
          action: 'clear' as const,
        })),
      ],
      mutation,
      { ...options, requestId, batchId },
    );
    await this.rememberAfterWrite(plan, result);
    return { ...result, unchangedKeys: [...plan.unchanged] };
  }

  /** Paket 4.1: several keys, one reason, one transaction (all-or-nothing). */
  async setSettingValues(
    entries: readonly { readonly key: string; readonly value: SettingValue }[],
    mutation: SettingsMutationInput,
    options: PersistSettingValuesOptions = {},
  ): Promise<PersistSettingValuesResult> {
    const seen = new Set(entries.map((entry) => entry.key));
    if (entries.length === 0 || seen.size !== entries.length) {
      throw new SettingsError('Batch must contain distinct keys');
    }
    return this.applySettingCommands(
      entries.map((entry) => ({ key: entry.key, value: entry.value })),
      mutation,
      options,
    );
  }

  /**
   * Read-after-write inside the same request must see the new value, not the
   * snapshot that was loaded before it (the install wizard writes a setting and
   * reads it back). A cleared key is remembered as its default — for a secret
   * that is "unset", not the old credential.
   */
  private async rememberAfterWrite(
    plan: SettingWritePlan,
    result: PersistSettingValuesResult,
  ): Promise<void> {
    const published = new Set<string>();
    const broadcastEntries: SettingsUpdatedRealtimePayload[] = [];
    let staleThresholdMirrorChanged = false;
    let staleThresholdMirrorValue: unknown;
    const rememberStaleThresholdMirror = (
      definition: SettingDefinition,
      value: unknown,
    ) => {
      if (
        definition.key !==
        settingKeys.privateOpsThresholdsWorkerHeartbeatStaleSeconds
      ) {
        return;
      }
      staleThresholdMirrorChanged = true;
      staleThresholdMirrorValue = value;
    };
    const publish = (definition: SettingDefinition) => {
      // W3.57: the socket event names the request that caused it, so a client
      // (and an incident timeline) can join the invalidation to the save.
      const realtime = toSettingsRealtimePayload(definition, result.requestId);
      const signature = realtime === null ? null : JSON.stringify(realtime);
      if (realtime !== null && signature !== null && !published.has(signature)) {
        published.add(signature);
        broadcastEntries.push(realtime);
        this.settingsRealtimeHub?.publish(realtime);
      }
    };
    for (const { definition, value } of plan.writes) {
      rememberSettingValue(definition.key, value);
      rememberCriticalSettingValue(definition.key, value);
      rememberStaleThresholdMirror(definition, value);
      publish(definition);
    }
    for (const { definition } of plan.clears) {
      if (!result.clearedKeys.includes(definition.key)) continue;
      const fallback = getSettingDefaultValue(definition);
      rememberSettingValue(definition.key, fallback);
      rememberCriticalSettingValue(definition.key, fallback);
      rememberStaleThresholdMirror(definition, fallback);
      publish(definition);
    }
    // Dependents that were reset are remembered too, so a read later in the
    // same request sees what the transaction wrote.
    for (const reset of result.resets) {
      const definition = this.registry.requireDefinition(reset.key);
      if (reset.action === 'delete') {
        const fallback = getSettingDefaultValue(definition);
        rememberSettingValue(definition.key, fallback);
        rememberStaleThresholdMirror(definition, fallback);
        continue;
      }
      const resetValue = validateSettingValue(definition, reset.value as SettingValue);
      rememberSettingValue(definition.key, resetValue);
      rememberCriticalSettingValue(definition.key, resetValue);
      rememberStaleThresholdMirror(definition, resetValue);
    }
    if (staleThresholdMirrorChanged) {
      await cacheWorkerHeartbeatStaleSeconds(
        this.redis,
        staleThresholdMirrorValue,
      );
    }
    await this.publishToOtherInstances(result.revision, broadcastEntries);
  }

  /**
   * Paket 5.3.3 (D7): what a screen shows in the confirmation modal before it
   * switches a setting off. Only dependents that are actually active are
   * listed, because only those will be changed.
   */
  async previewDependentResets(
    key: string,
  ): Promise<readonly SettingDependentReset[]> {
    const definition = this.registry.requireDefinition(key);
    const storedRows = await this.prisma.appSetting.findMany({
      select: { key: true, value: true },
    });
    const state = createSettingState({
      registry: this.registry,
      storedByKey: new Map(storedRows.map((row) => [row.key, row.value] as const)),
    });
    const projected = state.withOverrides(
      new Map([
        [
          definition.key,
          { value: toInactiveSettingValue(definition), isPending: true },
        ],
      ]),
    );
    const plans = planDependentResets({
      state: projected,
      parents: [definition.key],
      explicitKeys: new Set([definition.key]),
    });
    return plans.flatMap((plan) =>
      plan.resets.map((reset) => ({ ...reset, causedBy: plan.causedBy })),
    );
  }

  /**
   * W3.59 (`BA-settings-09`): the same preview, plus what a confirmation needs to
   * stay honest — the revision it was read at and a token that binds the plan, the
   * key and the actor. The plain `previewDependentResets` stays for callers that
   * only display the list.
   */
  async previewDependentResetsWithToken(
    key: string,
    actorSubject: string | null,
  ): Promise<{
    readonly items: readonly SettingDependentReset[];
    readonly revision: number;
    readonly token: string;
  }> {
    const items = await this.previewDependentResets(key);
    const revision = await this.readRevision();
    this.registry.requireDefinition(key);
    /*
      W3.59: a preview nobody owns cannot be confirmed by anybody — the token binds
      the actor precisely so a second administrator cannot accept the first one's
      plan. Refusing here keeps an anonymous caller from receiving a token that
      could never be used.
    */
    const actor = actorSubject?.trim() ?? '';
    if (actor.length === 0) {
      throw new SettingsError(
        'A settings preview requires an authenticated actor',
        settingsErrorCodes.previewInvalid,
        { reason: 'actor_required' },
      );
    }
    return {
      items,
      revision: settingsRevisionNumber(revision),
      token: createSettingsPreviewToken({
        key,
        actorSubject: actor,
        revision,
        resets: items.map(({ causedBy: _causedBy, ...reset }) => reset),
      }),
    };
  }

  private async collectByVisibility(
    visibility: 'public' | 'private',
  ): Promise<Readonly<Record<string, SettingValue | undefined>>> {
    const snapshot: Record<string, SettingValue | undefined> = {};
    for (const definition of this.registry.listByVisibility(visibility)) {
      snapshot[definition.key] = await this.resolveValue(definition);
    }
    return snapshot;
  }

  /**
   * Resolves one setting. Inside a request the whole `AppSetting` table is read once and
   * every later key is answered from that snapshot (see `settings-snapshot.ts`); outside
   * a request, and for clients that cannot list rows, this is the original single read.
   */
  private async resolveValue(
    definition: SettingDefinition,
  ): Promise<SettingValue | undefined> {
    if (isSecurityCriticalSetting(definition.key)) {
      const fresh = await readCriticalSettingValue(
        this.prisma as unknown as Parameters<typeof readCriticalSettingValue>[0],
        definition.key,
      );
      if (fresh.listed) {
        return this.validateStoredValue(
          definition,
          this.openStoredValue(definition, fresh.value),
        );
      }
      return this.validateStoredValue(
        definition,
        await this.readStoredValue(definition),
      );
    }
    const stored = await readSettingWithSnapshot({
      prisma: this.prisma as unknown as Parameters<
        typeof readSettingWithSnapshot
      >[0]['prisma'],
      key: definition.key,
      readOne: () => this.readStoredValue(definition),
    });
    /*
      W3.94 (`BA-settings-12`): the snapshot branch used to hand the raw column to
      validation, so a `secret` row answered with its `enc:v1:` envelope inside a
      request while the same key answered with plaintext outside one. Every branch
      now opens the value through the same boundary as `readStoredValue`.
    */
    return this.validateStoredValue(
      definition,
      this.openStoredValue(definition, stored),
    );
  }

  /**
   * The secret boundary, applied to a value that did **not** come from
   * `readStoredValue`: a row read from the per-request listing, or the critical
   * read's fresh row. A snapshot may hold either representation — the listing
   * holds what the column holds (ciphertext for a secret), while
   * `rememberAfterWrite` / `rememberCriticalSettingValue` keep the plaintext of
   * the write that just happened — and `readStoredSettingValue` is the function
   * that accepts both without guessing.
   */
  private openStoredValue(
    definition: SettingDefinition,
    stored: unknown,
  ): unknown {
    if (stored === null || stored === undefined) return null;
    return readStoredSettingValue(definition, stored) ?? null;
  }

  /**
   * The tail every read shares: a missing row falls back to the registry
   * default (a required key without one is an error), anything present must pass
   * the definition's own validation.
   */
  private validateStoredValue(
    definition: SettingDefinition,
    stored: unknown,
  ): SettingValue | undefined {
    if (stored === null || stored === undefined) {
      const defaultValue = getSettingDefaultValue(definition);
      if (defaultValue !== undefined) {
        return defaultValue;
      }
      if (definition.isRequired) {
        throw new SettingsError(`Required setting is missing: ${definition.key}`);
      }
      return undefined;
    }
    return validateSettingValue(definition, stored);
  }

  /**
   * W3.25 (`BA-settings-02`): tell every other instance what this commit
   * changed. Best-effort and after the commit - a broker that is down must not
   * roll back a saved setting, and the durable revision is what an instance
   * checks when the fast path is silent.
   */
  private async publishToOtherInstances(
    revision: bigint,
    entries: readonly SettingsUpdatedRealtimePayload[],
  ): Promise<void> {
    if (entries.length === 0) return;
    const message: SettingsRealtimeMessage = {
      version: 1,
      originId: settingsRealtimeInstanceId,
      revision: settingsRevisionNumber(revision),
      entries,
    };
    await publishSettingsRealtime(this.redis ?? null, message);
  }

  /**
   * The value that represents "switched off" for a definition — what the
   * preview projects so it can list the dependents a switch-off would reset.
   */
  private async readStoredValue(
    definition: SettingDefinition,
  ): Promise<unknown> {
    const stored = await this.prisma.appSetting.findUnique({
      where: { key: definition.key },
      select: { value: true },
    });
    // W3.24 (`BA-settings-01`): the only place a secret row is opened for the
    // application; callers get the plaintext and never the envelope.
    if (stored === null || stored === undefined) return null;
    return readStoredSettingValue(definition, stored.value) ?? null;
  }
}
