export async function register() {
  if (
    process.env.NEXT_RUNTIME === "nodejs" &&
    process.env.NEXT_PHASE !== "phase-production-build"
  ) {
    if (process.env.NODE_ENV === "production") {
      const { validateSecretConfig } = await import("@/lib/security/secret-crypto");
      validateSecretConfig();
      if (process.env.TRUST_PROXY !== "true") {
        console.warn(
          "[security] TRUST_PROXY is not enabled in production; per-client IP rate limiting requires a trusted reverse proxy.",
        );
      }
    }
    const { startGovernanceScheduler } = await import("@/lib/governance/scheduler");
    startGovernanceScheduler();
  }
}
