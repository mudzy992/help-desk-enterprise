import { PrismaPg } from "@prisma/adapter-pg";
import { PrismaClient } from "../../generated/prisma/client";
import type { PrismaService } from "../../common/prisma/prisma.service";
import { changeLogEntityTypes } from "../change-log/change-log.constants";
import { deleteChangeLogRows } from "../change-log/delete-change-log-rows";
import { applicationSettings } from "./definitions/application-settings";
import { createSettingsRegistry } from "./registry/create-settings-registry";
import { settingKeys } from "./setting-keys";
import { settingsErrorCodes } from "./settings.error";
import { SettingsService } from "./settings.service";
import { readSettingsRevision } from "./settings-revision";
import {
  resetSettingsSnapshots,
  setSharedSettingsSnapshotTtlMs,
} from "./settings-snapshot";
import { resetCriticalSnapshots } from "./settings-critical-snapshot";

/*
  W3.59 (`BA-settings-09`) against a real PostgreSQL.

  The unit spec proves the decisions; this one proves the *concurrency*: with two
  writers holding the same revision, exactly one commits and the other is told that
  its view is stale — with no row, no change-log entry and no realtime event from
  the loser. That is the finding's first acceptance criterion, and it is only
  observable against a database that really serialises the two transactions.

  The second scenario is the one the finding is actually about: a preview is only a
  promise while nothing changes, so a save that quotes a preview taken before
  another administrator wrote must be refused — not executed against the newer
  plan. Cleanup goes through `deleteChangeLogRows`, because `ChangeLog` refuses a
  plain `DELETE` by design (`W3.72`).
*/

const url = process.env.PRIVACY_IT_DATABASE_URL;
const describeIfDatabase = url ? describe : describe.skip;

describeIfDatabase("settings revision and preview (W3.59)", () => {
  jest.setTimeout(120_000);
  let prismaA: PrismaClient;
  let prismaB: PrismaClient;
  let serviceA: SettingsService;
  let serviceB: SettingsService;
  const registry = createSettingsRegistry(applicationSettings);
  const parentKey = settingKeys.privateEdgeExtensionEnabled;
  const dependents = [
    settingKeys.privateEdgeExtensionWsEnabled,
    settingKeys.privateEdgeExtensionRemoteEnabled,
    settingKeys.privateEdgeExtensionKillSwitchEnabled,
  ];
  const keys = [
    parentKey,
    ...dependents,
    settingKeys.publicBrandingAppName,
    settingKeys.publicBrandingSupportEmail,
  ];

  const clearRows = async (): Promise<void> => {
    await prismaA.appSetting.deleteMany({ where: { key: { in: keys } } });
    await deleteChangeLogRows(
      prismaA,
      {
        where: {
          entityType: changeLogEntityTypes.setting,
          entityId: { in: keys },
        },
      },
      "W3.59 integration cleanup",
    );
  };

  beforeAll(() => {
    prismaA = new PrismaClient({
      adapter: new PrismaPg({ connectionString: url! }),
    });
    prismaB = new PrismaClient({
      adapter: new PrismaPg({ connectionString: url! }),
    });
    serviceA = new SettingsService(
      registry,
      prismaA as unknown as PrismaService,
    );
    serviceB = new SettingsService(
      registry,
      prismaB as unknown as PrismaService,
    );
  });

  beforeEach(async () => {
    resetSettingsSnapshots();
    resetCriticalSnapshots();
    setSharedSettingsSnapshotTtlMs(5_000);
    await clearRows();
  });

  afterAll(async () => {
    await clearRows();
    await prismaA.$disconnect();
    await prismaB.$disconnect();
  });

  const countRows = async (entityId: string): Promise<number> =>
    prismaA.changeLog.count({
      where: { entityType: changeLogEntityTypes.setting, entityId },
    });

  it("lets exactly one of two writers holding the same revision commit", async () => {
    const revision = await readSettingsRevision(prismaA as unknown as never);
    const mutation = { reason: "W3.59 integracija", actorUserId: null };

    const [first, second] = await Promise.allSettled([
      serviceA.setSettingValue(
        settingKeys.publicBrandingAppName,
        "Prvi",
        mutation,
        {
          expectedRevision: revision,
        },
      ),
      serviceB.setSettingValue(
        settingKeys.publicBrandingAppName,
        "Drugi",
        mutation,
        {
          expectedRevision: revision,
        },
      ),
    ]);

    const outcomes = [first, second];
    expect(
      outcomes.filter((outcome) => outcome.status === "fulfilled"),
    ).toHaveLength(1);
    const rejected = outcomes.find((outcome) => outcome.status === "rejected");
    expect((rejected as PromiseRejectedResult).reason).toMatchObject({
      code: settingsErrorCodes.configStale,
    });

    // One value, one change-log row: the loser left nothing behind.
    const stored = await prismaA.appSetting.findUnique({
      where: { key: settingKeys.publicBrandingAppName },
      select: { value: true },
    });
    expect(["Prvi", "Drugi"]).toContain(stored?.value);
    expect(await countRows(settingKeys.publicBrandingAppName)).toBe(1);
  });

  it("refuses a save whose preview revision is no longer current, writing nothing", async () => {
    const revision = await readSettingsRevision(prismaA as unknown as never);
    const preview = await serviceA.previewDependentResetsWithToken(
      parentKey,
      "admin-1",
    );
    expect(preview.token).toEqual(expect.any(String));
    expect(Array.isArray(preview.items)).toBe(true);

    // Another administrator saves between the preview and the confirmation.
    await serviceB.setSettingValue(
      settingKeys.publicBrandingSupportEmail,
      "korekcija@visokograd.example",
      { reason: "W3.59 u međuvremenu", actorUserId: null },
      { expectedRevision: revision },
    );

    const error = await serviceA
      .setSettingValue(
        parentKey,
        false,
        { reason: "W3.59 isključi modul", actorUserId: "admin-1" },
        { resetDependents: true, previewToken: preview.token },
      )
      .catch((thrown: unknown) => thrown);

    expect(error).toMatchObject({ code: settingsErrorCodes.previewStale });

    // Nothing was written: no parent row, no dependent row, no change-log entry,
    // and therefore no realtime event built from one.
    const parentRow = await prismaA.appSetting.findUnique({
      where: { key: parentKey },
      select: { key: true },
    });
    expect(parentRow).toBeNull();
    for (const key of [parentKey, ...dependents]) {
      expect(await countRows(key)).toBe(0);
    }
    expect(await countRows(settingKeys.publicBrandingSupportEmail)).toBe(1);
  });
});
