import { validateSecretConfig } from "@/lib/security/secret-crypto";

export async function register() {
  if (
    process.env.NEXT_RUNTIME === "nodejs" &&
    process.env.NODE_ENV === "production" &&
    process.env.NEXT_PHASE !== "phase-production-build"
  ) {
    validateSecretConfig();
  }
}
