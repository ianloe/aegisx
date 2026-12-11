export async function register() {
  if (
    process.env.NEXT_RUNTIME === "nodejs" &&
    process.env.NEXT_PHASE !== "phase-production-build"
  ) {
    if (process.env.NODE_ENV === "production") {
      const { validateSecretConfig } = await import("@/lib/security/secret-crypto");
      validateSecretConfig();
      if (process.env.TRUST_PROXY !== "true" && process.env.ALLOW_NO_TRUSTED_PROXY !== "true") {
        throw new Error(
          "TRUST_PROXY=true is required in production for per-client rate limiting. Set ALLOW_NO_TRUSTED_PROXY=true only for local evaluation.",
        );
      }
      const { prisma } = await import("@/lib/prisma");
      const { assertNonOwnerDatabaseConnection } = await import("@/lib/security/db-guard");
      await assertNonOwnerDatabaseConnection(prisma);
    }
    const { startGovernanceScheduler } = await import("@/lib/governance/scheduler");
    startGovernanceScheduler();
  }
}
