import { PrismaService } from "./common/prisma/prisma.service";
import { seedManualDirectoryCatalog } from "./modules/directory-sync/seed-manual-directory-catalog";
import { seedStartingSlaProfiles } from "./modules/sla/seed-starting-sla-profiles";
import { runDatabaseSeed } from "./seed-database";

jest.mock("./common/prisma/prisma.service", () => ({
  PrismaService: jest.fn(),
}));
jest.mock("./modules/directory-sync/seed-manual-directory-catalog", () => ({
  seedManualDirectoryCatalog: jest.fn(),
}));
jest.mock("./modules/sla/seed-starting-sla-profiles", () => ({
  seedStartingSlaProfiles: jest.fn(),
}));

describe("database seed client lifecycle", () => {
  const connect = jest.fn();
  const disconnect = jest.fn();

  beforeEach(() => {
    jest.clearAllMocks();
    (PrismaService as jest.Mock).mockImplementation(() => ({
      $connect: connect,
      $disconnect: disconnect,
    }));
    connect.mockResolvedValue(undefined);
    disconnect.mockResolvedValue(undefined);
    (seedStartingSlaProfiles as jest.Mock).mockResolvedValue(undefined);
    (seedManualDirectoryCatalog as jest.Mock).mockResolvedValue(undefined);
  });

  it("uses the shared PrismaService and connects before running seeds", async () => {
    const order: string[] = [];
    connect.mockImplementation(async () => {
      order.push("connect");
    });
    (seedStartingSlaProfiles as jest.Mock).mockImplementation(async () => {
      order.push("sla");
    });
    (seedManualDirectoryCatalog as jest.Mock).mockImplementation(async () => {
      order.push("directory");
    });
    disconnect.mockImplementation(async () => {
      order.push("disconnect");
    });

    await runDatabaseSeed();

    expect(PrismaService).toHaveBeenCalledTimes(1);
    expect(order).toEqual(["connect", "sla", "directory", "disconnect"]);
  });

  it("disconnects the shared client if a seed fails", async () => {
    (seedStartingSlaProfiles as jest.Mock).mockRejectedValue(
      new Error("seed failed"),
    );

    await expect(runDatabaseSeed()).rejects.toThrow("seed failed");
    expect(disconnect).toHaveBeenCalledTimes(1);
    expect(seedManualDirectoryCatalog).not.toHaveBeenCalled();
  });
});
