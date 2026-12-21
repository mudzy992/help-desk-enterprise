import "dotenv/config";
import { PrismaService } from "./common/prisma/prisma.service";
import type { PrismaService as PrismaServiceType } from "./common/prisma/prisma.service";
import { seedManualDirectoryCatalog } from "./modules/directory-sync/seed-manual-directory-catalog";
import { seedStartingSlaProfiles } from "./modules/sla/seed-starting-sla-profiles";

export async function runDatabaseSeed(
  createClient: () => PrismaServiceType = () => new PrismaService(),
): Promise<void> {
  const prisma = createClient();
  try {
    // Match application startup: fail before any seed writes if the DB is not
    // reachable, and use the shared pool sizing, transport checks and metrics.
    await prisma.$connect();
    await seedStartingSlaProfiles(prisma);
    await seedManualDirectoryCatalog(prisma);
  } finally {
    await prisma.$disconnect();
  }
}

if (require.main === module) {
  void runDatabaseSeed();
}
