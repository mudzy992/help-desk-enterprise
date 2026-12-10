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
  createSettingCommandError,
  mapChangeLogErrorToSettingsError,
} from './settings.error';
import { assertSettingValueWritable } from './settings-write-commands';
import {
  newSettingsBatchId,
  resolveSettingsRequestId,
  toSettingsCorrelationKind,
} from './settings-mutation-correlation';
import {
  assertPreviewTokenCoversKey,
  assertSettingsPreviewCurrent,
  createPreviewInvalid,
  readSettingsPreviewToken,
} from './settings-preview-token';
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
  /**
   * W3.57 (`BA-settings-07`): the correlation id the caller already resolved, so
   * every row of one batch shares it. Left out, this function resolves its own —
   * the ambient request id, or a minted `settings-<kind>:<uuid>`.
   */
  readonly requestId?: string;
  /**
   * W3.58 (`BA-settings-08`): the logical change every entry of this operation
   * belongs to, shared by the parent and the dependents it reset. Left out, this
   * function mints one — so even a caller that only cares about a single key
   * cannot produce children that point at nothing.
   */
  readonly batchId?: string;
  /**
   * W3.59 (`BA-settings-09`): the token the confirmation modal was handed by
   * `GET /settings/dependents`. When present, the reset plan must still be the one
   * that was previewed (same revision, same keys/actions/values, same actor) or
   * nothing is written — a stale preview never executes a *different* plan.
   */
  readonly previewToken?: string;
};

export type PersistSettingValuesResult = {
  readonly updatedKeys: readonly string[];
  /**
   * W3.56 (`BA-settings-06`): keys whose row was erased by an explicit `clear`.
   * Only keys that actually had a row — clearing what was never stored is a
   * no-op, not an audit entry.
   */
  readonly clearedKeys: readonly string[];
  /** W3.56: keys accepted with `action: "unchanged"` — nothing was written. */
  readonly unchangedKeys: readonly string[];
  /**
   * W3.57 (`BA-settings-07`): the id every change-log row of this commit carries.
   * Returned to the caller so the API response, the log and the realtime event
   * can be joined without guessing.
   */
  readonly requestId: string;
  /**
   * W3.58 (`BA-settings-08`): the batch the change-log rows name. Equal on the
   * parent entry and on every per-key entry a dependency reset wrote.
   */
  readonly batchId: string;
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
 * W3.56 (`BA-settings-06`): one item is one command. `clear` has no value and
 * erases the row; everything else is a `replace`.
 */
export type SettingValueItem = {
  readonly definition: SettingDefinition;
  readonly value?: SettingValue;
  readonly action?: 'replace' | 'clear';
};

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
  items: readonly SettingValueItem[],
  mutation: SettingsMutationInput,
  options: PersistSettingValuesOptions = {},
): Promise<PersistSettingValuesResult> {
  const reason = readRequiredReason(mutation.reason);
  const source: SettingsWriteSource = options.source ?? 'admin';
  // W3.57: one id for the whole operation — resolved from the caller, the ambient
  // request, or minted — so a ten-key pack is one traceable change, not ten.
  const requestId =
    options.requestId ??
    resolveSettingsRequestId({
      requestId: mutation.requestId,
      kind: toSettingsCorrelationKind(source),
    });
  /*
    W3.58 (`BA-settings-08`): one batch id for the operation. It is what the
    parent entry and every per-key reset entry say they belong to, so "what else
    changed when this switch went off?" is a query, not a timestamp comparison.
  */
  const batchId = options.batchId ?? newSettingsBatchId();
  // W3.55: before validation and before the transaction. A read-only key is not
  // a value problem — refusing it first keeps a batch from writing its editable
  // half and then failing on the install-owned key.
  assertSettingsWritableBy(
    items.map((item) => item.definition),
    source,
  );
  const replacements = items.filter(
    (item) => (item.action ?? 'replace') === 'replace',
  );
  const clears = items.filter((item) => item.action === 'clear');
  const validated = new Map<SettingDefinition, SettingValue>();
  for (const item of replacements) {
    if (item.value === undefined) {
      throw createSettingCommandError({
        key: item.definition.key,
        action: 'replace',
        reason: 'value_required',
      });
    }
    const value = validateSettingValue(item.definition, item.value);
    // Refuse the placeholder before the transaction: storing `[REDACTED]` is the
    // defect this package closes, and it must fail for every writer (API, CLI,
    // install), not only the one that happens to know about it.
    assertSettingValueWritable(item.definition, value);
    validated.set(item.definition, value);
  }
  const explicitKeys = new Set(items.map((item) => item.definition.key));
  const dirtyKeys = new Set(explicitKeys);

  const clearedKeys: string[] = [];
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
        items.map((item) => [
          item.definition.key,
          item.action === 'clear'
            ? { isRemoved: true, isPending: true }
            : { value: validated.get(item.definition), isPending: true },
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

    /*
      W3.59 (`BA-settings-09`): the preview check lives *here* — after the plan has
      been recomputed from the locked state, before the first row is written. A
      caller that confirmed "these four keys will be disabled" gets either exactly
      that plan or a 409 with nothing changed; it never gets a different plan
      because another administrator was faster.
    */
    if (options.previewToken !== undefined) {
      const token = readSettingsPreviewToken(options.previewToken);
      if (options.resetDependents !== true) {
        throw createPreviewInvalid('reset_not_confirmed');
      }
      assertPreviewTokenCoversKey(token, explicitKeys);
      assertSettingsPreviewCurrent({
        token,
        actorSubject: mutation.actorUserId,
        currentRevision,
        resets: resetsByParent.get(token.key)?.resets ?? [],
      });
    }

    /*
      W3.58: the parent entry's id is what its reset children name as their cause.
      Collected as the rows are written, because the children are written after.
    */
    const parentChangeLogIds = new Map<string, string>();
    for (const { definition } of replacements) {
      const value = validated.get(definition);
      if (value === undefined) continue;
      const resets = resetsByParent.get(definition.key)?.resets;
      const changeLogId = await writeSetting(
        transaction,
        definition,
        value,
        reason,
        mutation.actorUserId,
        {
          resetDependents: resets,
          source,
          requestId,
          ...(resets === undefined || resets.length === 0 ? {} : { batchId }),
        },
      );
      if (changeLogId !== null) parentChangeLogIds.set(definition.key, changeLogId);
    }
    for (const { definition } of clears) {
      const cleared = await clearSetting(transaction, definition, reason, mutation.actorUserId, {
        source,
        requestId,
      });
      if (cleared.cleared) {
        clearedKeys.push(definition.key);
      }
    }

    /*
      W3.58 (`BA-settings-08`): a reset is a change to *that key*, so it gets its
      own entry. Before this it existed only as a line in the parent's
      `resetDependents` list, which meant the history of the dependent key showed
      nothing at all: no actor, no reason, no before/after — and "who switched
      this off?" could only be answered by reading every parent entry and hoping
      the list still matched.

      The child names its cause three ways, each answering a different question:
      `causationId` (column) → the parent **row**, so the link survives a rename
      of anything; `after.causedBy` → the parent **key**, readable without a join;
      `after.batchId` → the operation, shared by the parent and every sibling.
      Values stay redacted exactly like the parent's.
    */
    const applied: SettingDependentReset[] = [];
    for (const plan of plans) {
      const parentChangeLogId = parentChangeLogIds.get(plan.causedBy);
      for (const reset of plan.resets) {
        const definition = registry.requireDefinition(reset.key);
        const childOptions = {
          source,
          requestId,
          batchId,
          causedBy: plan.causedBy,
          ...(parentChangeLogId === undefined
            ? {}
            : { causationId: parentChangeLogId }),
        };
        if (reset.action === 'delete') {
          await clearSetting(transaction, definition, reason, mutation.actorUserId, childOptions);
          dirtyKeys.add(reset.key);
          applied.push({ ...reset, causedBy: plan.causedBy });
          continue;
        }
        await writeSetting(
          transaction,
          definition,
          reset.value as SettingValue,
          reason,
          mutation.actorUserId,
          childOptions,
        );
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
    updatedKeys: replacements.map((item) => item.definition.key),
    clearedKeys,
    unchangedKeys: [],
    requestId,
    batchId,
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
    readonly source?: SettingsWriteSource;
    readonly requestId?: string;
    /** W3.58: set on the parent entry when it has resets to group. */
    readonly batchId?: string;
    /** W3.58: set on a reset child — the key whose switch-off caused it. */
    readonly causedBy?: string;
    /** W3.58: the parent change-log row, for a reset child. */
    readonly causationId?: string;
  } = {},
): Promise<string | null> {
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
  const recorded = await recordChangeLog(asChangeLogTransaction(transaction), {
    entityType: changeLogEntityTypes.setting,
    entityId: definition.key,
    reason,
    actorUserId,
    // W3.57: the row commits to the operation that caused it.
    requestId: options.requestId,
    // W3.58: a reset child points at the parent row that caused it.
    ...(options.causationId === undefined ? {} : { causationId: options.causationId }),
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
      ...(options.causedBy === undefined ? {} : { causedBy: options.causedBy }),
      ...(options.batchId === undefined ? {} : { batchId: options.batchId }),
    }),
  });
  return recorded.id;
}

/**
 * W3.56 (`BA-settings-06`): `clear` erases the row, so the key falls back to its
 * default (a secret becomes *unset* — that is what an operator calling `clear`
 * means). The change log entry is a `delete`: `before` is the value that existed,
 * `after` is empty. An unreadable stored value must still be clearable, so a
 * failed decryption is logged as "no readable before" instead of blocking the fix.
 */
async function clearSetting(
  transaction: SettingsTransaction,
  definition: SettingDefinition,
  reason: string,
  actorUserId: string | null,
  options: {
    readonly source?: SettingsWriteSource;
    readonly requestId?: string;
    /** W3.58: set on a reset child that erased the key. */
    readonly batchId?: string;
    readonly causedBy?: string;
    readonly causationId?: string;
  } = {},
): Promise<{ readonly cleared: boolean; readonly changeLogId: string | null }> {
  const stored = await transaction.appSetting.findUnique({
    where: { key: definition.key },
    select: { value: true },
  });
  // Clearing a key that has no row is a no-op, and a no-op is not an audit entry.
  if (stored === null) return { cleared: false, changeLogId: null };
  let beforeValue: SettingValue | undefined;
  try {
    beforeValue = validateSettingValue(
      definition,
      readStoredSettingValue(definition, stored.value),
    );
  } catch {
    beforeValue = undefined;
  }
  await transaction.appSetting.deleteMany({ where: { key: definition.key } });
  const recorded = await recordChangeLog(asChangeLogTransaction(transaction), {
    entityType: changeLogEntityTypes.setting,
    entityId: definition.key,
    reason,
    actorUserId,
    // W3.57: a `clear` is as traceable as a `replace`.
    requestId: options.requestId,
    // W3.58: a reset that erased the key points at the row that caused it.
    ...(options.causationId === undefined ? {} : { causationId: options.causationId }),
    diff: buildSettingChangeLogDiff({
      definition,
      action: 'delete',
      beforeValue,
      ...(options.source === undefined || options.source === 'admin'
        ? {}
        : { writeSource: options.source }),
      ...(options.causedBy === undefined ? {} : { causedBy: options.causedBy }),
      ...(options.batchId === undefined ? {} : { batchId: options.batchId }),
    }),
  });
  return { cleared: true, changeLogId: recorded.id };
}

function readRequiredReason(reason: string): string {
  try {
    return requireChangeReason(reason);
  } catch (error) {
    mapChangeLogErrorToSettingsError(error);
  }
}
