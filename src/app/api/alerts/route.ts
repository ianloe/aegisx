import { NextResponse } from "next/server";
import { z } from "zod";
import { AlertChannel } from "@prisma/client";
import { prisma } from "@/lib/prisma";
import { requireApiSession } from "@/lib/auth/session";
import { assetReadScopeWhere, canWrite, hasPermission } from "@/lib/rbac";
import { writeAuditLog } from "@/lib/audit";
import { runGovernanceDigestAlerts } from "@/lib/governance/alerts";
import { maskSecretValue, validateSafeHttpUrl } from "@/lib/security/url-guard";
import { decryptSecret, encryptSecret } from "@/lib/security/secret-crypto";

async function getAlertDeliveryScopeWhere(session: {
  id: string;
  role: "ADMIN" | "GOVERNANCE_OFFICE" | "ASSET_OWNER" | "ASSESSOR" | "EXECUTIVE" | "AUDITOR";
  businessUnitId: string | null;
}) {
  if (session.role !== "ASSET_OWNER") return {};
  const assetWhere = assetReadScopeWhere(session);
  const [assets, gateRequests, shadowCandidates] = await Promise.all([
    prisma.aIAsset.findMany({ where: assetWhere, select: { id: true } }),
    prisma.stageGateRequest.findMany({ where: { asset: assetWhere }, select: { id: true } }),
    prisma.shadowAiCandidate.findMany({ where: { matchedAsset: assetWhere }, select: { id: true } }),
  ]);
  const allowedAssetIds = assets.map((a) => a.id);
  const allowedGateIds = gateRequests.map((g) => g.id);
  const allowedShadowIds = shadowCandidates.map((s) => s.id);
  return {
    OR: [
      { entityType: null },
      { entityId: null },
      { entityType: { in: ["AI_ASSET", "ASSET"] }, entityId: { in: allowedAssetIds } },
      { entityType: "STAGE_GATE_REQUEST", entityId: { in: allowedGateIds } },
      { entityType: "SHADOW_AI", entityId: { in: allowedShadowIds } },
    ],
  };
}

export async function GET() {
  const auth = await requireApiSession("assets:read");
  if (auth.error) return auth.error;

  const isAdmin = hasPermission(auth.session.role, "admin:config");
  const deliveryWhere = await getAlertDeliveryScopeWhere(auth.session);
  const [rules, deliveries, unreadCount] = await Promise.all([
    prisma.alertRule.findMany({ orderBy: { eventType: "asc" } }),
    prisma.alertDelivery.findMany({ where: deliveryWhere, orderBy: { createdAt: "desc" }, take: 30 }),
    prisma.alertDelivery.count({ where: { ...deliveryWhere, isRead: false } }),
  ]);

  const safeRules = isAdmin
    ? rules.map((r) => ({ ...r, webhookUrl: decryptSecret(r.webhookUrl) || null }))
    : rules.map((r) => ({
        ...r,
        webhookUrl: maskSecretValue(decryptSecret(r.webhookUrl)),
        telegramChatId: r.telegramChatId ? "Configured" : null,
      }));

  return NextResponse.json({ rules: safeRules, deliveries, unreadCount });
}

const patchAlertSchema = z.discriminatedUnion("action", [
  z.object({
    action: z.literal("UPDATE_RULE"),
    id: z.string().min(1),
    isEnabled: z.boolean(),
    channel: z.nativeEnum(AlertChannel),
    webhookUrl: z.string().nullable().optional(),
    telegramChatId: z.string().nullable().optional(),
  }),
  z.object({
    action: z.literal("MARK_READ"),
    deliveryId: z.string().optional(),
    markAllRead: z.boolean().optional(),
  }),
]);

export async function PATCH(request: Request) {
  const body = await request.json();
  const parsed = patchAlertSchema.safeParse(body);
  if (!parsed.success) {
    return NextResponse.json({ error: "Invalid alert update payload." }, { status: 400 });
  }

  if (parsed.data.action === "MARK_READ") {
    const auth = await requireApiSession("assets:read");
    if (auth.error) return auth.error;
    if (!canWrite(auth.session.role)) {
      return NextResponse.json({ error: "Read-only roles cannot modify alert state." }, { status: 403 });
    }

    const deliveryWhere = await getAlertDeliveryScopeWhere(auth.session);
    if (parsed.data.markAllRead) {
      await prisma.alertDelivery.updateMany({ where: { ...deliveryWhere, isRead: false }, data: { isRead: true } });
    } else if (parsed.data.deliveryId) {
      await prisma.alertDelivery.updateMany({
        where: { ...deliveryWhere, id: parsed.data.deliveryId },
        data: { isRead: true },
      });
    }
    return NextResponse.json({ ok: true });
  }

  const auth = await requireApiSession("admin:config");
  if (auth.error) return auth.error;

  const ruleData = parsed.data;
  if (ruleData.channel === "WEBHOOK" && ruleData.webhookUrl) {
    const check = validateSafeHttpUrl(ruleData.webhookUrl, {
      allowPrivateNetwork: process.env.ALLOW_LOCAL_WEBHOOKS === "true",
    });
    if (!check.valid) {
      return NextResponse.json({ error: check.error || "Invalid webhook URL." }, { status: 400 });
    }
  }

  const updated = await prisma.$transaction(async (tx) => {
    const before = await tx.alertRule.findUnique({ where: { id: ruleData.id } });
    if (!before) return null;
    const encryptedWebhook = ruleData.webhookUrl ? encryptSecret(ruleData.webhookUrl) : null;
    const rule = await tx.alertRule.update({
      where: { id: ruleData.id },
      data: {
        isEnabled: ruleData.isEnabled,
        channel: ruleData.channel,
        webhookUrl: encryptedWebhook,
        telegramChatId: ruleData.telegramChatId || null,
      },
    });
    await writeAuditLog(tx, {
      actorId: auth.session.id,
      actorEmail: auth.session.email,
      action: "UPDATE_ALERT_RULE",
      entityType: "ALERT_RULE",
      entityId: rule.id,
      beforeState: { ...before, webhookUrl: maskSecretValue(decryptSecret(before.webhookUrl)) },
      afterState: { ...rule, webhookUrl: maskSecretValue(ruleData.webhookUrl) },
    });
    return { ...rule, webhookUrl: ruleData.webhookUrl || null };
  });

  if (!updated) {
    return NextResponse.json({ error: "Alert rule not found." }, { status: 404 });
  }
  return NextResponse.json({ rule: updated });
}

export async function POST() {
  const auth = await requireApiSession("admin:config");
  if (auth.error) return auth.error;

  const result = await runGovernanceDigestAlerts();
  return NextResponse.json(result);
}
