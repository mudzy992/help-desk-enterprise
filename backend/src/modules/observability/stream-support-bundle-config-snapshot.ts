import type { Prisma } from '../../generated/prisma/client';
import { Readable } from 'node:stream';
import type {
  SettingsRegistry,
  SettingValue,
} from '../settings/settings.types';
import {
  createSupportBundleConfigSnapshot,
  supportBundleConfigInventoryFieldAllowlist,
} from './support-bundle-content-allowlist';

/**
 * Only aggregate counts are queried. The serializer must never fetch or project
 * configuration rows, business text, identifiers, schemas, templates, or steps.
 */
type SupportBundleConfigReadClient = Pick<
  Prisma.TransactionClient,
  | 'routingRule'
  | 'businessHoursCalendar'
  | 'slaProfile'
  | 'slaRule'
  | 'slaEscalationRule'
  | 'priorityMatrixRule'
  | 'service'
  | 'formVersion'
  | 'organizationalUnit'
  | 'group'
  | 'responseTemplate'
  | 'playbook'
>;

type CountDelegate = {
  count(args?: Record<string, unknown>): Promise<number>;
};

/**
 * Creates a dedicated W9.19 diagnostic snapshot. Field projection is default-
 * deny and registry metadata is rechecked immediately before JSON serialization.
 */
export function createSupportBundleConfigSnapshotStream(input: {
  readonly prisma: SupportBundleConfigReadClient;
  readonly settings: Readonly<Record<string, SettingValue>>;
  readonly registry: SettingsRegistry;
  readonly capturedAt: Date;
  readonly signal?: AbortSignal;
}): Readable {
  return Readable.from(streamConfigSnapshotJson(input), { objectMode: false });
}

async function* streamConfigSnapshotJson(input: {
  readonly prisma: SupportBundleConfigReadClient;
  readonly settings: Readonly<Record<string, SettingValue>>;
  readonly registry: SettingsRegistry;
  readonly capturedAt: Date;
  readonly signal?: AbortSignal;
}): AsyncGenerator<string> {
  throwIfAborted(input.signal);
  const inventory = await countConfigurationRows(input.prisma, input.signal);
  throwIfAborted(input.signal);

  const snapshot = createSupportBundleConfigSnapshot({
    capturedAt: input.capturedAt,
    settings: input.settings,
    registry: input.registry,
    inventory,
  });
  const serialized = JSON.stringify(snapshot);
  if (serialized === undefined) {
    throw new TypeError('Support bundle snapshot could not be serialized');
  }
  yield `${serialized}\n`;
}

async function countConfigurationRows(
  prisma: SupportBundleConfigReadClient,
  signal: AbortSignal | undefined,
): Promise<Record<string, number>> {
  throwIfAborted(signal);
  const countByField: ReadonlyArray<
    readonly [(typeof supportBundleConfigInventoryFieldAllowlist)[number], Promise<number>]
  > = [
    ['routingRules', countRows(prisma.routingRule)],
    ['businessHoursCalendars', countRows(prisma.businessHoursCalendar)],
    ['slaProfiles', countRows(prisma.slaProfile)],
    ['slaRules', countRows(prisma.slaRule)],
    ['slaEscalationRules', countRows(prisma.slaEscalationRule)],
    ['priorityMatrixRules', countRows(prisma.priorityMatrixRule)],
    ['services', countRows(prisma.service)],
    ['formVersions', countRows(prisma.formVersion)],
    ['organizationalUnits', countRows(prisma.organizationalUnit)],
    ['groups', countRows(prisma.group)],
    [
      'responseTemplates',
      countRows(prisma.responseTemplate, { where: { ownerUserId: null } }),
    ],
    ['playbooks', countRows(prisma.playbook)],
  ];
  const counts = await Promise.all(countByField.map(([, count]) => count));
  throwIfAborted(signal);
  return Object.fromEntries(
    countByField.map(([field], index) => [field, counts[index]]),
  );
}

function countRows(
  delegate: unknown,
  args?: Record<string, unknown>,
): Promise<number> {
  const count = (delegate as CountDelegate).count;
  if (typeof count !== 'function') {
    throw new TypeError('Support bundle config delegate does not support count()');
  }
  return count.call(delegate, args);
}

function throwIfAborted(signal: AbortSignal | undefined): void {
  if (signal?.aborted) {
    throw signal.reason instanceof Error
      ? signal.reason
      : new Error('Support bundle generation was cancelled');
  }
}
