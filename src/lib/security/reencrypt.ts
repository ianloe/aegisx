import crypto from "crypto";
import { PrismaClient } from "@prisma/client";
import { decryptSecret, encryptSecret } from "./secret-crypto";

export interface ReencryptReport {
  usersChecked: number;
  usersReencrypted: number;
  aiConfigsChecked: number;
  aiConfigsReencrypted: number;
  alertRulesChecked: number;
  alertRulesReencrypted: number;
  failures: Array<{ model: string; id: string; reason: string }>;
}

function isEncryptedWithCurrentKey(stored: string): boolean {
  const PREFIX = "enc:v1:";
  if (!stored.startsWith(PREFIX)) return false;
  const encKey = process.env.ENCRYPTION_KEY?.trim();
  const material = encKey || process.env.SESSION_SECRET?.trim() || "dev-only-insecure-session-secret-do-not-use-in-prod";
  const currentKey = crypto.createHash("sha256").update(`aegis-secret-encryption-v1:${material}`).digest();
  const parts = stored.slice(PREFIX.length).split(".");
  if (parts.length !== 3) return false;
  try {
    const iv = Buffer.from(parts[0], "base64url");
    const tag = Buffer.from(parts[1], "base64url");
    const data = Buffer.from(parts[2], "base64url");
    const decipher = crypto.createDecipheriv("aes-256-gcm", currentKey, iv);
    decipher.setAuthTag(tag);
    Buffer.concat([decipher.update(data), decipher.final()]);
    return true;
  } catch {
    return false;
  }
}

function reencryptValue(stored: string): { status: "current" | "updated" | "failed"; nextValue?: string } {
  if (isEncryptedWithCurrentKey(stored)) {
    return { status: "current" };
  }
  const plaintext = decryptSecret(stored);
  if (!plaintext) {
    return { status: "failed" };
  }
  const nextValue = encryptSecret(plaintext);
  return { status: "updated", nextValue };
}

/**
 * Idempotently re-encrypts all stored secrets (TOTP secrets, AI API keys, and alert webhooks)
 * under the active ENCRYPTION_KEY. Never logs secret material and never overwrites undecryptable values.
 */
export async function reencryptAllSecrets(db: PrismaClient): Promise<ReencryptReport> {
  const report: ReencryptReport = {
    usersChecked: 0,
    usersReencrypted: 0,
    aiConfigsChecked: 0,
    aiConfigsReencrypted: 0,
    alertRulesChecked: 0,
    alertRulesReencrypted: 0,
    failures: [],
  };

  const users = await db.user.findMany({
    where: { mfaSecret: { not: null } },
    select: { id: true, mfaSecret: true },
  });
  for (const u of users) {
    if (!u.mfaSecret) continue;
    report.usersChecked++;
    const res = reencryptValue(u.mfaSecret);
    if (res.status === "failed") {
      report.failures.push({ model: "User.mfaSecret", id: u.id, reason: "Unable to decrypt with current or fallback keys." });
    } else if (res.status === "updated" && res.nextValue) {
      await db.user.update({ where: { id: u.id }, data: { mfaSecret: res.nextValue } });
      report.usersReencrypted++;
    }
  }

  const aiCfg = await db.governanceConfig.findUnique({ where: { key: "AI_INSIGHTS_PROVIDER" } });
  if (aiCfg && aiCfg.valueJson && typeof aiCfg.valueJson === "object") {
    const json = { ...(aiCfg.valueJson as Record<string, unknown>) };
    if (typeof json.apiKey === "string" && json.apiKey.trim()) {
      report.aiConfigsChecked++;
      const res = reencryptValue(json.apiKey);
      if (res.status === "failed") {
        report.failures.push({ model: "GovernanceConfig.AI_INSIGHTS_PROVIDER", id: aiCfg.id, reason: "Unable to decrypt AI API key." });
      } else if (res.status === "updated" && res.nextValue) {
        json.apiKey = res.nextValue;
        await db.governanceConfig.update({
          where: { id: aiCfg.id },
          data: { valueJson: json as unknown as object },
        });
        report.aiConfigsReencrypted++;
      }
    }
  }

  const rules = await db.alertRule.findMany({
    where: { webhookUrl: { not: null } },
    select: { id: true, webhookUrl: true },
  });
  for (const r of rules) {
    if (!r.webhookUrl) continue;
    report.alertRulesChecked++;
    const res = reencryptValue(r.webhookUrl);
    if (res.status === "failed") {
      report.failures.push({ model: "AlertRule.webhookUrl", id: r.id, reason: "Unable to decrypt webhook URL." });
    } else if (res.status === "updated" && res.nextValue) {
      await db.alertRule.update({ where: { id: r.id }, data: { webhookUrl: res.nextValue } });
      report.alertRulesReencrypted++;
    }
  }

  return report;
}
