import { validateSecretConfig } from "@/lib/security/secret-crypto";

export async function register() {
  if (
    process.env.NEXT_RUNTIME === "nodejs" &&
    process.env.NEXT_PHASE !== "phase-production-build"
  ) {
    if (process.env.NODE_ENV === "production") {
      validateSecretConfig();
    }
    const { startGovernanceScheduler } = await import("@/lib/governance/scheduler");
    startGovernanceScheduler();
  }
}
