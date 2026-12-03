import { randomBytes } from 'node:crypto';
import { PrismaPg } from '@prisma/adapter-pg';
import { PrismaClient } from '../../generated/prisma/client';
import type { PrismaService } from '../../common/prisma/prisma.service';
import { applicationSettings } from './definitions/application-settings';
import { createSettingsRegistry } from './registry/create-settings-registry';
import { settingKeys } from './setting-keys';
import { SettingsError, settingsErrorCodes } from './settings.error';
import { SettingsService } from './settings.service';

/*
  W3.26 (`BA-settings-03`) against a real PostgreSQL, with two connections.

  The audit's scenario, verbatim: one writer switches a parent off, another
  switches its dependent on, and the parent still looks active in the second
  writer's snapshot. The rows the two transactions touch do not overlap, so
  PostgreSQL takes no write conflict and both commits can pass their own final
  check. Two proofs are needed:

  1. **with a revision** - both writers carry the revision they read, so exactly
     one commits and the other gets `CONFIG_STALE` (the acceptance sentence);
  2. **without one** - the lock still serializes them, so the second writer reads
     what the first committed and refuses or resets accordingly. No combination
     of outcomes leaves a dependent on without its parent.
*/

const url = process.env.PRIVACY_IT_DATABASE_URL;
const describeIfDatabase = url ? describe : describe.skip;

process.env.SETTINGS_ENCRYPTION_KEY =
  process.env.SETTINGS_ENCRYPTION_KEY ?? randomBytes(32).toString('base64');

const parentKey = settingKeys.privateAnnouncementsEnabled;
const dependentKey = settingKeys.privateAnnouncementsAgentsMayPublish;
// Two keys that do not constrain each other: the only thing that can refuse a
// write to one of them is the revision check, not the dependency gate.
const unrelatedKeys = [
  settingKeys.publicBrandingAppName,
  settingKeys.publicMaintenanceEnabled,
] as const;
const touchedKeys = [...unrelatedKeys, parentKey, dependentKey];

describeIfDatabase('settings concurrency (W3.26)', () => {
  jest.setTimeout(120_000);
  const registry = createSettingsRegistry(applicationSettings);
  const mutation = { reason: 'W3.26 concurrency proof', actorUserId: null };
  let clientA: PrismaClient;
  let clientB: PrismaClient;
  let instanceA: SettingsService;
  let instanceB: SettingsService;

  beforeAll(() => {
    clientA = new PrismaClient({ adapter: new PrismaPg({ connectionString: url! }) });
    clientB = new PrismaClient({ adapter: new PrismaPg({ connectionString: url! }) });
    instanceA = new SettingsService(registry, clientA as unknown as PrismaService);
    instanceB = new SettingsService(registry, clientB as unknown as PrismaService);
  });

  beforeEach(async () => {
    await clientA.appSetting.deleteMany({ where: { key: { in: touchedKeys } } });
  });

  afterAll(async () => {
    await clientA.appSetting.deleteMany({ where: { key: { in: touchedKeys } } });
    await clientA.$disconnect();
    await clientB.$disconnect();
  });

  async function activeState(): Promise<{ parent: boolean; dependent: boolean }> {
    const rows = await clientA.appSetting.findMany({
      where: { key: { in: [parentKey, dependentKey] } },
      select: { key: true, value: true },
    });
    const value = (key: string): boolean => {
      const row = rows.find((candidate) => candidate.key === key);
      const stored = row?.value;
      return typeof stored === 'boolean' ? stored : false;
    };
    return { parent: value(parentKey), dependent: value(dependentKey) };
  }

  function expectValid(state: { parent: boolean; dependent: boolean }): void {
    // The invariant of every `requires`: a dependent is never on alone.
    expect(state.parent || !state.dependent).toBe(true);
  }

  it('lets exactly one of two writers that read the same revision commit', async () => {
    const revision = await instanceA.readRevision();

    // Unrelated keys on purpose: neither write can be refused by the dependency
    // gate, so the loser can only be refused by the revision check.
    const outcomes = await Promise.allSettled([
      instanceA.setSettingValue(unrelatedKeys[0], 'Naziv A', mutation, {
        expectedRevision: revision,
      }),
      instanceB.setSettingValue(unrelatedKeys[1], true, mutation, {
        expectedRevision: revision,
      }),
    ]);

    const fulfilled = outcomes.filter((outcome) => outcome.status === 'fulfilled');
    const rejected = outcomes.filter(
      (outcome): outcome is PromiseRejectedResult => outcome.status === 'rejected',
    );
    expect(fulfilled).toHaveLength(1);
    expect(rejected).toHaveLength(1);
    const refusal = rejected[0]!.reason;
    expect(refusal).toBeInstanceOf(SettingsError);
    expect((refusal as SettingsError).code).toBe(settingsErrorCodes.configStale);
    expect((await instanceA.readRevision())).toBe(revision + 1n);
  });

  it('keeps the invariant under the parent-off / dependent-on race, with no revision', async () => {
    // Parent is on and the dependent is on: the state the race starts from.
    await instanceA.setSettingValues(
      [
        { key: dependentKey, value: true },
        { key: parentKey, value: true },
      ],
      mutation,
    );
    expect(await activeState()).toEqual({ parent: true, dependent: true });

    const outcomes = await Promise.allSettled([
      // The administrator switching the feature off, confirming the reset.
      instanceA.setSettingValue(parentKey, false, mutation, { resetDependents: true }),
      // Somebody else switching the dependent on, having seen the parent on.
      instanceB.setSettingValue(dependentKey, true, mutation),
    ]);

    expectValid(await activeState());
    for (const outcome of outcomes) {
      if (outcome.status === 'rejected') {
        // A refusal is a legitimate outcome here (the gate says "switch the
        // parent on first"); an invariant violation is not.
        expect(outcome.reason).toBeInstanceOf(SettingsError);
      }
    }
  });

  it('serializes a burst of dependent writes behind the same lock', async () => {
    await instanceA.setSettingValues(
      [
        { key: parentKey, value: true },
        { key: dependentKey, value: false },
      ],
      mutation,
    );

    const before = await instanceA.readRevision();
    const outcomes = await Promise.allSettled([
      instanceA.setSettingValue(dependentKey, true, mutation),
      instanceB.setSettingValue(dependentKey, true, mutation),
      instanceA.setSettingValue(parentKey, false, mutation, { resetDependents: true }),
    ]);

    expectValid(await activeState());
    const fulfilled = outcomes.filter((outcome) => outcome.status === 'fulfilled').length;
    expect(fulfilled).toBeGreaterThan(0);
    // One revision per commit and nothing else: the counter describes writes
    // that happened, not writers that tried.
    expect(await instanceA.readRevision()).toBe(before + BigInt(fulfilled));
  });
});
