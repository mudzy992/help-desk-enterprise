import { changeLogEntityTypes } from '../change-log/change-log.constants';
import { recordChangeLog } from '../change-log/record-change-log';
import { requireChangeReason } from '../change-log/require-change-reason';
import { PrismaService } from '../../common/prisma/prisma.service';
import { buildSettingChangeLogDiff } from './build-setting-change-log-diff';
import { findDependencyViolations } from './evaluate-setting-conditions';
import {
  planDependentResets,
  type SettingDependentReset,
} from './plan-dependent-resets';
import { createSettingState } from './setting-state';
import { mapVisibilityToPersistence } from './settings.persistence-map';
import { bumpSettingsRevision } from './settings-revision';
import { lockSettingsWrites } from './settings-write-lock';
import { runSettingsTransaction, type SettingsTransaction } from './settings-transaction';
import {
  readStoredSettingValue,
  toStoredSettingValue,
} from './settings-secret-storage';
import {
  getSettingDefaultValue,
  validateSettingValue,
} from './settings-value';
import {
  createConfigStaleError,
  createDependencyUnmetError,
  mapChangeLogErrorToSettingsError,
} from './settings.error';
import { assertSettingsWritableBy } from './settings-write-policy';
import type {
  SettingDefinition,
  SettingsMutationInput,
  SettingsRegistry,
  SettingsWriteSource,
  SettingValue,
} from './settings.types';
import { asChangeLogTransaction } from '../change-log/change-log-transaction';

export type PersistSettingValuesOptions = {
  /**
   * Paket 5.3.3 (D7): the caller confirmed the reset of everything that depends
   * on a setting it is switching off. Without it such a write is refused with
   * `SETTING_DEPENDENCY_UNMET`, so a dependent can never be left switched on
   * without its parent.
   */
  readonly resetDependents?: boolean;
  /**
   * W3.26 (`BA-settings-03`): the revision the caller read before deciding what
   * to write. When the configuration moved in between, the write is refused with
   * `CONFIG_STALE` and nothing is changed - the dependency checks stay the
   * caller's "is this allowed?" and this stays "is my view still current?".
   */
  readonly expectedRevision?: bigint;
  /**
   * W3.55 (`BA-settings-04`): who is writing. Defaults to `admin`, which cannot
   * touch a `workflow`-owned key. The install wizard, the checklist and the
   * rerun CLI pass their own source, and the change log records it.
   */
  readonly source?: SettingsWriteSource;
};

export type PersistSettingValuesResult = {
  readonly updatedKeys: readonly string[];
  readonly resets: readonly SettingDependentReset[];
  /**
   * W3.25 (`BA-settings-02`): the settings revision this commit produced. One
   * number per transaction, so a batch of five keys is still one change for the
   * cache and the realtime bridge.
   */
  readonly revision: bigint;
};

export async function persistSettingValue(
  prisma: PrismaService,
  registry: SettingsRegistry,
  definition: SettingDefinition,
  value: SettingValue,
  mutation: SettingsMutationInput,
  options: PersistSettingValuesOptions = {},
): Promise<PersistSettingValuesResult> {
  return persistSettingValues(
    prisma,
    registry,
    [{ definition, value }],
    mutation,
    options,
  );
}

/**
 * Paket 4.1: several keys under one reason, all-or-nothing. Every value is
 * validated before anything is written, then all rows and change-log entries
 * go into a single transaction (one change-log entry per key, as before).
 *
 * Paket 5.3.3: the same transaction now also enforces setting dependencies.
 * The state is projected first (so "set the URL and switch the integration on"
 * in one batch is legal), dependents of everything being switched off are
 * planned, and after the writes the resulting state is verified inside the
 * transaction — a violation rolls the whole change back.
 */
export async function persistSettingValues(
  prisma: PrismaService,
  registry: SettingsRegistry,
  items: readonly { readonly definition: SettingDefinition; readonly value: SettingValue }[],
  mutation: SettingsMutationInput,
  options: PersistSettingValuesOptions = {},
): Promise<PersistSettingValuesResult> {
  const reason = readRequiredReason(mutation.reason);
  const source: SettingsWriteSource = options.source ?? 'admin';
  // W3.55: before validation and before the transaction. A read-only key is not
  // a value problem — refusing it first keeps a batch from writing its editable
  // half and then failing on the install-owned key.
  assertSettingsWritableBy(
    items.map((item) => item.definition),
    source,
  );
  const validated = items.map((item) =>
    validateSettingValue(item.definition, item.value),
  );
  const explicitKeys = new Set(items.map((item) => item.definition.key));
  const dirtyKeys = new Set(explicitKeys);

  const committed = await runSettingsTransaction(prisma, async (transaction) => {
    // W3.26: take the config lock *before* reading anything. Every settings
    // writer queues here, so the state read below cannot be overtaken by a
    // transaction that commits after the read and before the commit.
    const { revision: currentRevision } = await lockSettingsWrites(transaction);
    if (
      options.expectedRevision !== undefined &&
      options.expectedRevision !== currentRevision
    ) {
      throw createConfigStaleError({
        expectedRevision: options.expectedRevision,
        actualRevision: currentRevision,
        retryable: true,
      });
    }
    const currentState = await readState(transaction, registry);
    const projectedState = currentState.withOverrides(
      new Map(
        items.map((item, index) => [
          item.definition.key,
          { value: validated[index], isPending: true },
        ]),
      ),
    );
    // Only a setting that is switched *off* by this request can strand its
    // dependents; one that is switched on is the case the gate rejects.
    const switchedOff = items
      .map((item) =>
        projectedState.read(item.definition.key).isActive
          ? null
          : item.definition.key,
      )
      .filter((key): key is string => key !== null);
    const plans = options.resetDependents
      ? planDependentResets({
          state: projectedState,
          parents: switchedOff,
          explicitKeys,
        })
      : [];
    const resetsByParent = new Map(plans.map((plan) => [plan.causedBy, plan]));

    for (const [index, { definition }] of items.entries()) {
      await writeSetting(transaction, definition, validated[index], reason, mutation.actorUserId, {
        resetDependents: resetsByParent.get(definition.key)?.resets,
        source,
      });
    }

    const applied: SettingDependentReset[] = [];
    for (const plan of plans) {
      for (const reset of plan.resets) {
        const definition = registry.requireDefinition(reset.key);
        if (reset.action === 'delete') {
          await transaction.appSetting.deleteMany({ where: { key: reset.key } });
          dirtyKeys.add(reset.key);
          applied.push({ ...reset, causedBy: plan.causedBy });
          continue;
        }
        await writeSetting(transaction, definition, reset.value as SettingValue, reason, mutation.actorUserId, {
          // The reset is already listed in the entry of the setting that caused
          // it (D7: one logical change with the list of keys).
          skipChangeLog: true,
          source,
        });
        dirtyKeys.add(reset.key);
        applied.push({ ...reset, causedBy: plan.causedBy });
      }
    }

    const resultingState = await readState(transaction, registry);
    const violations = findDependencyViolations(resultingState, [
      ...dirtyKeys,
      ...resultingState.transitiveDependentsOf([...dirtyKeys]),
    ]);
    if (violations.length > 0) {
      throw createDependencyUnmetError(violations);
    }
    // W3.25: the revision belongs to the same commit as the rows it describes.
    const revision = await bumpSettingsRevision(transaction);
    return { resets: applied, revision };
  });

  return {
    updatedKeys: [...explicitKeys],
    resets: committed.resets,
    revision: committed.revision,
  };
}

async function readState(
  transaction: SettingsTransaction,
  registry: SettingsRegistry,
) {
  const rows = await transaction.appSetting.findMany({
    select: { key: true, value: true },
  });
  return createSettingState({
    registry,
    // W3.24: dependency evaluation reads secret values too (a switch is on
    // because its secret is set), so the state is built from plaintext. A row
    // whose key left the registry is passed through untouched: it is not a
    // secret this code can classify, and refusing the write would make an old
    // row block every later settings save.
    storedByKey: new Map(
      rows.map((row) => {
        const definition = registry.getDefinition(row.key);
        return [
          row.key,
          definition === undefined
            ? row.value
            : readStoredSettingValue(definition, row.value),
        ] as const;
      }),
    ),
  });
}

async function writeSetting(
  transaction: SettingsTransaction,
  definition: SettingDefinition,
  validated: SettingValue,
  reason: string,
  actorUserId: string | null,
  options: {
    readonly resetDependents?: readonly Omit<SettingDependentReset, 'causedBy'>[];
    readonly skipChangeLog?: boolean;
    readonly source?: SettingsWriteSource;
  } = {},
): Promise<void> {
  const persistence = mapVisibilityToPersistence(definition.visibility);
  const stored = await transaction.appSetting.findUnique({
    where: { key: definition.key },
    select: { value: true },
  });
  const beforeValue =
    stored === null
      ? getSettingDefaultValue(definition)
      : validateSettingValue(
          definition,
          readStoredSettingValue(definition, stored.value),
        );
  // W3.24 (`BA-settings-01`): a secret leaves this function encrypted. Nothing
  // above the storage boundary sees the envelope.
  const storedValue = toStoredSettingValue(definition, validated);
  await transaction.appSetting.upsert({
    where: { key: definition.key },
    create: {
      key: definition.key,
      value: storedValue,
      scope: persistence.scope,
      isSecret: persistence.isSecret,
      description: definition.description,
    },
    update: {
      value: storedValue,
      scope: persistence.scope,
      isSecret: persistence.isSecret,
      description: definition.description,
    },
  });
  if (options.skipChangeLog === true) {
    return;
  }
  await recordChangeLog(asChangeLogTransaction(transaction), {
    entityType: changeLogEntityTypes.setting,
    entityId: definition.key,
    reason,
    actorUserId,
    diff: buildSettingChangeLogDiff({
      definition,
      action: stored === null ? 'create' : 'update',
      beforeValue,
      afterValue: validated,
      resetDependents: options.resetDependents,
      // W3.55: an install-owned key written by the wizard says so in the log.
      ...(options.source === undefined || options.source === 'admin'
        ? {}
        : { writeSource: options.source }),
    }),
  });
}

function readRequiredReason(reason: string): string {
  try {
    return requireChangeReason(reason);
  } catch (error) {
    mapChangeLogErrorToSettingsError(error);
  }
}
