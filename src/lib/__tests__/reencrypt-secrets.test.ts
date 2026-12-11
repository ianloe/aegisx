import { afterEach, describe, expect, it, vi } from "vitest";
import { PrismaClient } from "@prisma/client";
import { decryptSecret, encryptSecret } from "../security/secret-crypto";
import { reencryptAllSecrets } from "../security/reencrypt";

describe("Task 7: Idempotent Secret Re-encryption", () => {
  const prevEncKey = process.env.ENCRYPTION_KEY;
  const prevPrevKey = process.env.ENCRYPTION_KEY_PREVIOUS;
  const prevSessSecret = process.env.SESSION_SECRET;

  afterEach(() => {
    vi.unstubAllEnvs();
    if (prevEncKey === undefined) delete process.env.ENCRYPTION_KEY;
    else process.env.ENCRYPTION_KEY = prevEncKey;
    if (prevPrevKey === undefined) delete process.env.ENCRYPTION_KEY_PREVIOUS;
    else process.env.ENCRYPTION_KEY_PREVIOUS = prevPrevKey;
    if (prevSessSecret === undefined) delete process.env.SESSION_SECRET;
    else process.env.SESSION_SECRET = prevSessSecret;
  });

  it("re-encrypts TOTP, AI API key, and webhook URL under new ENCRYPTION_KEY and leaves undecryptable values untouched", async () => {
    vi.stubEnv("NODE_ENV", "production");
    process.env.SESSION_SECRET = "s".repeat(64);
    process.env.ENCRYPTION_KEY = "a".repeat(64);

    const oldTotp = encryptSecret("JBSWY3DPEHPK3PXP");
    const oldAiKey = encryptSecret("sk-live-test-key");
    const oldWebhook = encryptSecret("https://hooks.example.org/aegis");
    const corruptCipher = "enc:v1:invalidiv.invalidtag.invaliddata";

    // Rotate to new key B with A in ENCRYPTION_KEY_PREVIOUS
    process.env.ENCRYPTION_KEY = "b".repeat(64);
    process.env.ENCRYPTION_KEY_PREVIOUS = "a".repeat(64);

    const userUpdate = vi.fn(async () => ({}));
    const cfgUpdate = vi.fn(async () => ({}));
    const ruleUpdate = vi.fn(async () => ({}));

    const mockDb = {
      user: {
        findMany: vi.fn(async () => [
          { id: "u-1", mfaSecret: oldTotp },
          { id: "u-bad", mfaSecret: corruptCipher },
        ]),
        update: userUpdate,
      },
      governanceConfig: {
        findUnique: vi.fn(async () => ({
          id: "cfg-1",
          key: "AI_INSIGHTS_PROVIDER",
          valueJson: { provider: "OPENAI", apiKey: oldAiKey },
        })),
        update: cfgUpdate,
      },
      alertRule: {
        findMany: vi.fn(async () => [{ id: "rule-1", webhookUrl: oldWebhook }]),
        update: ruleUpdate,
      },
    } as unknown as PrismaClient;

    const report = await reencryptAllSecrets(mockDb);
    expect(report.usersChecked).toBe(2);
    expect(report.usersReencrypted).toBe(1);
    expect(report.aiConfigsChecked).toBe(1);
    expect(report.aiConfigsReencrypted).toBe(1);
    expect(report.alertRulesChecked).toBe(1);
    expect(report.alertRulesReencrypted).toBe(1);
    expect(report.failures).toHaveLength(1);
    expect(report.failures[0]?.id).toBe("u-bad");

    // Verify new ciphertexts decrypt WITHOUT ENCRYPTION_KEY_PREVIOUS
    delete process.env.ENCRYPTION_KEY_PREVIOUS;
    const newTotp = (userUpdate.mock.calls[0] as unknown as [{ data: { mfaSecret: string } }])[0].data.mfaSecret;
    const newAiKey = (
      cfgUpdate.mock.calls[0] as unknown as [{ data: { valueJson: { apiKey: string } } }]
    )[0].data.valueJson.apiKey;
    const newWebhook = (ruleUpdate.mock.calls[0] as unknown as [{ data: { webhookUrl: string } }])[0].data
      .webhookUrl;

    expect(decryptSecret(newTotp)).toBe("JBSWY3DPEHPK3PXP");
    expect(decryptSecret(newAiKey)).toBe("sk-live-test-key");
    expect(decryptSecret(newWebhook)).toBe("https://hooks.example.org/aegis");

    // Corrupt user must NOT have been overwritten
    expect(userUpdate).toHaveBeenCalledTimes(1);

    // Idempotency: re-running with already-current ciphertexts makes 0 updates
    const idempotentDb = {
      user: {
        findMany: vi.fn(async () => [{ id: "u-1", mfaSecret: newTotp }]),
        update: vi.fn(),
      },
      governanceConfig: {
        findUnique: vi.fn(async () => ({
          id: "cfg-1",
          key: "AI_INSIGHTS_PROVIDER",
          valueJson: { provider: "OPENAI", apiKey: newAiKey },
        })),
        update: vi.fn(),
      },
      alertRule: {
        findMany: vi.fn(async () => [{ id: "rule-1", webhookUrl: newWebhook }]),
        update: vi.fn(),
      },
    } as unknown as PrismaClient;

    const secondReport = await reencryptAllSecrets(idempotentDb);
    expect(secondReport.usersReencrypted).toBe(0);
    expect(secondReport.aiConfigsReencrypted).toBe(0);
    expect(secondReport.alertRulesReencrypted).toBe(0);
    expect(secondReport.failures).toHaveLength(0);
  });
});
