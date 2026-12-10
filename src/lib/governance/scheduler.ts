import { runGovernanceDigestAlerts } from "./alerts";
import { anchorLatestAuditEntry } from "@/lib/audit";
import { prisma } from "@/lib/prisma";
import { log } from "@/lib/logger";

const SIX_HOURS_MS = 6 * 60 * 60 * 1000;
const globalForScheduler = globalThis as unknown as {
  aegisSchedulerStarted?: boolean;
};

export function startGovernanceScheduler() {
  if (globalForScheduler.aegisSchedulerStarted) return;
  globalForScheduler.aegisSchedulerStarted = true;

  const runTasks = async () => {
    await runGovernanceDigestAlerts();
    await anchorLatestAuditEntry(prisma);
  };

  const timer = setInterval(() => {
    runTasks().catch((err) => {
      log("error", "Scheduled governance alert scan failed", {
        error: err instanceof Error ? err.message : String(err),
      });
    });
  }, SIX_HOURS_MS);

  if (typeof timer.unref === "function") {
    timer.unref();
  }
}
