import { PrismaClient } from "@prisma/client";
import { reencryptAllSecrets } from "../src/lib/security/reencrypt";

async function main() {
  const prisma = new PrismaClient();
  try {
    const report = await reencryptAllSecrets(prisma);
    console.log(
      JSON.stringify({
        status: report.failures.length === 0 ? "ok" : "completed_with_failures",
        usersChecked: report.usersChecked,
        usersReencrypted: report.usersReencrypted,
        aiConfigsChecked: report.aiConfigsChecked,
        aiConfigsReencrypted: report.aiConfigsReencrypted,
        alertRulesChecked: report.alertRulesChecked,
        alertRulesReencrypted: report.alertRulesReencrypted,
        failureCount: report.failures.length,
        failures: report.failures,
      }),
    );
    if (report.failures.length > 0) {
      process.exitCode = 1;
    }
  } finally {
    await prisma.$disconnect();
  }
}

main().catch((err) => {
  console.error("Re-encryption failed:", err instanceof Error ? err.message : String(err));
  process.exit(1);
});
