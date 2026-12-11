import { runGovernanceDigestAlerts } from "./alerts";
import { anchorLatestAuditEntry } from "@/lib/audit";
import { prisma } from "@/lib/prisma";
import { log } from "@/lib/logger";

const SIX_HOURS_MS = 6 * 60 * 60 * 1000;
const globalForScheduler = globalThis as unknown as {
  aegisSchedulerStarted?: boolean;
};

function getAnchorIntervalMs(): number {
  const raw = Number(process.env.AUDIT_ANCHOR_INTERVAL_MINUTES || 15);
  const minutes = Number.isFinite(raw) && raw >= 1 ? raw : 15;
  return minutes * 60 * 1000;
}

export function startGovernanceScheduler() {
  if (globalForScheduler.aegisSchedulerStarted) return;
  globalForScheduler.aegisSchedulerStarted = true;

  if (process.env.NODE_ENV === "production" && !process.env.AUDIT_ANCHOR_URL?.trim()) {
    log(
      "warn",
      "AUDIT_ANCHOR_URL is not set; a local anchor file can be rewritten by the application or host root.",
    );
  }

  const runAnchor = () => {
    anchorLatestAuditEntry(prisma).catch((err) => {
      log("error", "Audit log anchoring failed", {
        error: err instanceof Error ? err.message : String(err),
      });
    });
  };

  // Anchor once shortly after start-up once the database is reachable.
  const startupAnchorTimer = setTimeout(runAnchor, 2000);
  if (typeof startupAnchorTimer.unref === "function") {
    startupAnchorTimer.unref();
  }

  const anchorTimer = setInterval(runAnchor, getAnchorIntervalMs());
  if (typeof anchorTimer.unref === "function") {
    anchorTimer.unref();
  }

  const digestTimer = setInterval(() => {
    runGovernanceDigestAlerts().catch((err) => {
      log("error", "Scheduled governance alert scan failed", {
        error: err instanceof Error ? err.message : String(err),
      });
    });
  }, SIX_HOURS_MS);

  if (typeof digestTimer.unref === "function") {
    digestTimer.unref();
  }
}
