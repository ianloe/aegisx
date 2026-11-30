export async function register() {
  if (process.env.NEXT_RUNTIME === "nodejs") {
    const { startGovernanceScheduler } = await import("./lib/governance/scheduler");
    startGovernanceScheduler();
  }
}
