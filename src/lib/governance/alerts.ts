import { AlertChannel, Prisma } from "@prisma/client";
import { prisma } from "@/lib/prisma";
import { validateSafeOutboundUrl } from "@/lib/security/url-guard";
import { decryptSecret } from "@/lib/security/secret-crypto";

export interface DispatchAlertInput {
  eventType: string;
  title: string;
  message: string;
  severity?: "INFO" | "WARNING" | "CRITICAL";
  entityType?: string;
  entityId?: string;
}

export async function dispatchAlert(
  client: Prisma.TransactionClient | typeof prisma,
  input: DispatchAlertInput,
) {
  const rule = await client.alertRule.findUnique({ where: { eventType: input.eventType } });
  if (rule && !rule.isEnabled) {
    return null;
  }

  const channel: AlertChannel = rule?.channel ?? "IN_APP";
  let delivered = true;

  const decryptedWebhook = decryptSecret(rule?.webhookUrl);

  if (channel === "WEBHOOK" && decryptedWebhook) {
    const check = await validateSafeOutboundUrl(decryptedWebhook, {
      allowPrivateNetwork: process.env.ALLOW_LOCAL_WEBHOOKS === "true",
    });
    if (!check.valid) {
      delivered = false;
    } else {
      try {
        const res = await fetch(decryptedWebhook, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          redirect: "error",
          signal: AbortSignal.timeout(8000),
          body: JSON.stringify({
            text: `[Aegis ${input.severity ?? "INFO"}] ${input.title}: ${input.message}`,
            title: input.title,
            message: input.message,
            severity: input.severity ?? "INFO",
            eventType: input.eventType,
            entityType: input.entityType,
            entityId: input.entityId,
            timestamp: new Date().toISOString(),
          }),
        });
        delivered = res.ok;
      } catch {
        delivered = false;
      }
    }
  } else if (channel === "TELEGRAM" && decryptedWebhook && rule?.telegramChatId) {
    try {
      const botToken = decryptedWebhook.trim();
      const res = await fetch(`https://api.telegram.org/bot${encodeURIComponent(botToken)}/sendMessage`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        signal: AbortSignal.timeout(8000),
        body: JSON.stringify({
          chat_id: rule.telegramChatId.trim(),
          text: `[Aegis ${input.severity ?? "INFO"}] ${input.title}\n\n${input.message}`,
        }),
      });
      delivered = res.ok;
    } catch {
      delivered = false;
    }
  }

  return client.alertDelivery.create({
    data: {
      eventType: input.eventType,
      title: input.title,
      message: input.message,
      severity: input.severity ?? "INFO",
      entityType: input.entityType ?? null,
      entityId: input.entityId ?? null,
      channel,
      delivered,
    },
  });
}

export async function runGovernanceDigestAlerts() {
  const now = new Date();
  const [overdueActions, overdueAppraisals, openRisks, appetiteCfg] = await Promise.all([
    prisma.action.count({ where: { status: { not: "DONE" }, dueDate: { lt: now } } }),
    prisma.aaefAppraisal.count({ where: { dueDate: { lt: now }, status: { not: "COMPLETED" } } }),
    prisma.risk.findMany({ where: { status: { not: "CLOSED" } } }),
    prisma.governanceConfig.findUnique({ where: { key: "RISK_APPETITE" } }),
  ]);

  const maxAcceptable = Number(
    (appetiteCfg?.valueJson as Record<string, unknown> | undefined)?.maxAcceptableResidualScore ?? 12,
  );
  const appetiteBreaches = openRisks.filter((r) => r.residualLikelihood * r.residualImpact > maxAcceptable).length;

  const deliveries = [];
  if (appetiteBreaches > 0) {
    deliveries.push(
      await dispatchAlert(prisma, {
        eventType: "RISK_APPETITE_BREACH",
        title: `Risk Appetite Breach Alert (${appetiteBreaches})`,
        message: `${appetiteBreaches} open risk(s) exceed the configured residual risk appetite threshold (${maxAcceptable}).`,
        severity: "CRITICAL",
        entityType: "PORTFOLIO",
        entityId: "RISK_APPETITE",
      }),
    );
  }
  if (overdueAppraisals > 0) {
    deliveries.push(
      await dispatchAlert(prisma, {
        eventType: "APPRAISAL_OVERDUE",
        title: `Overdue AAEF Appraisals (${overdueAppraisals})`,
        message: `${overdueAppraisals} agent AAEF appraisal(s) are past their due date and require assessment.`,
        severity: "WARNING",
        entityType: "PORTFOLIO",
        entityId: "AAEF_APPRAISAL",
      }),
    );
  }
  if (overdueActions > 0 || (appetiteBreaches === 0 && overdueAppraisals === 0)) {
    deliveries.push(
      await dispatchAlert(prisma, {
        eventType: "ACTION_OVERDUE",
        title: "Aegis Governance Digest",
        message: `Portfolio scan: ${appetiteBreaches} risk appetite breach(es), ${overdueActions} overdue action(s), ${overdueAppraisals} overdue AAEF appraisal(s).`,
        severity: appetiteBreaches > 0 || overdueActions > 0 ? "WARNING" : "INFO",
        entityType: "PORTFOLIO",
        entityId: "DIGEST",
      }),
    );
  }

  return {
    digest: { appetiteBreaches, overdueActions, overdueAppraisals },
    deliveries,
  };
}
