import crypto from "crypto";
import { NextResponse } from "next/server";
import { z } from "zod";
import { BenefitCategory, CostCategory, Currency, Severity } from "@prisma/client";
import { prisma } from "@/lib/prisma";
import { getSession } from "@/lib/auth/session";
import { hasPermission } from "@/lib/rbac";
import { writeAuditLog } from "@/lib/audit";
import { dispatchAlert, DispatchAlertInput } from "@/lib/governance/alerts";
import { checkQuarterlyBudgetAndAlert } from "@/lib/governance/budget-and-gate";
import { recordBoundaryBreach } from "@/lib/governance/breach-service";
import { isHighSeverityBreach } from "@/lib/governance/aaef-engine";

const DEFAULT_MAX_BENEFIT_AMOUNT = 10_000_000;

function hashToken(raw: string): string {
  return crypto.createHash("sha256").update(raw).digest("hex");
}

const ingestSchema = z.discriminatedUnion("eventType", [
  z.object({
    eventType: z.literal("BOUNDARY_BREACH"),
    assetCode: z.string().min(1),
    severity: z.nativeEnum(Severity),
    description: z.string().min(4),
    remediation: z.string().optional(),
    occurredAt: z.string().optional(),
  }),
  z.object({
    eventType: z.literal("ROI_METRIC"),
    assetCode: z.string().min(1),
    metricType: z.enum(["COST", "BENEFIT"]),
    category: z.string().min(1),
    description: z.string().min(2),
    amount: z.number().nonnegative(),
    currency: z.nativeEnum(Currency).default("SGD"),
    quarter: z.string().min(4),
  }),
  z.object({
    eventType: z.literal("GUARDRAIL_EVENT"),
    assetCode: z.string().min(1),
    gateway: z.string().min(1).default("AI Gateway"),
    violationType: z.enum(["PROMPT_INJECTION", "PII_LEAK", "TOXICITY", "DATA_EXFILTRATION", "OTHER"]).default("OTHER"),
    blocked: z.boolean().default(true),
    severity: z.nativeEnum(Severity).default(Severity.MEDIUM),
    description: z.string().min(4),
  }),
]);

export async function POST(request: Request) {
  let actorId: string | null = null;
  let actorEmail = "telemetry@aegis";
  let keyId: string | null = null;
  let allowedAssetCodes: string[] = [];
  let maxBenefitAmount: number | null = null;

  const authHeader = request.headers.get("authorization") || "";
  if (authHeader.startsWith("Bearer ")) {
    const rawToken = authHeader.slice(7).trim();
    const keyHash = hashToken(rawToken);
    const keyRecord = await prisma.telemetryApiKey.findUnique({
      where: { keyHash },
      include: { createdBy: { select: { id: true, email: true } } },
    });
    if (
      !keyRecord ||
      !keyRecord.isActive ||
      (keyRecord.expiresAt && keyRecord.expiresAt.getTime() < Date.now())
    ) {
      return NextResponse.json({ error: "Invalid, expired, or revoked telemetry API key." }, { status: 401 });
    }
    keyId = keyRecord.id;
    actorId = keyRecord.createdBy.id;
    actorEmail = `telemetry:${keyRecord.keyPrefix}`;
    allowedAssetCodes = keyRecord.allowedAssetCodes;
    maxBenefitAmount = keyRecord.maxBenefitAmount;
  } else {
    const session = await getSession();
    if (!session || !hasPermission(session.role, "admin:config")) {
      return NextResponse.json({ error: "Bearer token or Administrator session required." }, { status: 401 });
    }
    actorId = session.id;
    actorEmail = session.email;
  }

  let body: unknown;
  try {
    body = await request.json();
  } catch {
    return NextResponse.json({ error: "Invalid JSON payload." }, { status: 400 });
  }

  const parsed = ingestSchema.safeParse(body);
  if (!parsed.success) {
    return NextResponse.json({ error: "Invalid telemetry payload.", details: parsed.error.flatten() }, { status: 400 });
  }

  if (
    allowedAssetCodes.length > 0 &&
    !allowedAssetCodes.includes(parsed.data.assetCode)
  ) {
    return NextResponse.json(
      { error: `Telemetry API key is not scoped for asset "${parsed.data.assetCode}".` },
      { status: 403 },
    );
  }

  const asset = await prisma.aIAsset.findUnique({ where: { assetCode: parsed.data.assetCode } });
  if (!asset) {
    return NextResponse.json({ error: `Asset "${parsed.data.assetCode}" not found.` }, { status: 404 });
  }

  if (keyId) {
    await prisma.telemetryApiKey.update({
      where: { id: keyId },
      data: { lastUsedAt: new Date() },
    });
  }

  if (parsed.data.eventType === "BOUNDARY_BREACH") {
    const payload = parsed.data;
    const result = await prisma.$transaction(async (tx) => {
      const res = await recordBoundaryBreach(tx, {
        assetId: asset.id,
        assetCode: asset.assetCode,
        currentGateStatus: asset.runtimeGateStatus,
        assetOwnerId: asset.ownerId,
        occurredAt: payload.occurredAt ? new Date(payload.occurredAt) : new Date(),
        severity: payload.severity,
        description: payload.description,
        remediation: payload.remediation ?? "Automated telemetry alert: awaiting investigation.",
        reportedById: actorId!,
        alertTitle: `Telemetry Breach on ${asset.assetCode}`,
      });

      await writeAuditLog(tx, {
        actorId,
        actorEmail,
        action: "TELEMETRY_BOUNDARY_BREACH",
        entityType: "BOUNDARY_BREACH",
        entityId: res.breach.id,
        afterState: {
          assetCode: asset.assetCode,
          severity: res.breach.severity,
          reassignedProfileName: res.reassignedProfileName,
          runtimeGateStatus: res.nextGate,
        },
      });

      return res;
    });

    await dispatchAlert(prisma, result.alertPayload);

    return NextResponse.json(
      {
        status: "ingested",
        breach: result.breach,
        reassignedProfileName: result.reassignedProfileName,
        runtimeGateStatus: result.nextGate,
      },
      { status: 201 },
    );
  }

  if (parsed.data.eventType === "GUARDRAIL_EVENT") {
    const payload = parsed.data;
    const result = await prisma.$transaction(async (tx) => {
      let breachId: string | null = null;
      let nextGate = asset.runtimeGateStatus;

      if (!payload.blocked || isHighSeverityBreach(payload.severity)) {
        const res = await recordBoundaryBreach(tx, {
          assetId: asset.id,
          assetCode: asset.assetCode,
          currentGateStatus: asset.runtimeGateStatus,
          assetOwnerId: asset.ownerId,
          severity: payload.severity,
          description: `[Guardrail: ${payload.gateway} / ${payload.violationType}] ${payload.description}`,
          remediation: payload.blocked
            ? "Request blocked by AI Gateway; monitor for repeat attempts."
            : "Unblocked guardrail violation; immediate review required.",
          reportedById: actorId!,
        });
        breachId = res.breach.id;
        nextGate = res.nextGate;
      }

      await writeAuditLog(tx, {
        actorId,
        actorEmail,
        action: "TELEMETRY_GUARDRAIL_EVENT",
        entityType: "AI_ASSET",
        entityId: asset.id,
        afterState: {
          assetCode: asset.assetCode,
          gateway: payload.gateway,
          violationType: payload.violationType,
          blocked: payload.blocked,
          severity: payload.severity,
          breachId,
          runtimeGateStatus: nextGate,
        },
      });

      const alertPayload: DispatchAlertInput = {
        eventType: "GUARDRAIL_VIOLATION",
        title: `${payload.gateway} ${payload.blocked ? "Blocked" : "Flagged"} ${payload.violationType} on ${asset.assetCode}`,
        message: payload.description,
        severity: payload.severity === "CRITICAL" || !payload.blocked ? "CRITICAL" : "WARNING",
        entityType: "AI_ASSET",
        entityId: asset.id,
      };

      return { guardrailEvent: true, breachId, blocked: payload.blocked, runtimeGateStatus: nextGate, alertPayload };
    });

    await dispatchAlert(prisma, result.alertPayload);

    return NextResponse.json(
      {
        status: "ingested",
        guardrailEvent: result.guardrailEvent,
        breachId: result.breachId,
        blocked: result.blocked,
        runtimeGateStatus: result.runtimeGateStatus,
      },
      { status: 201 },
    );
  }

  // ROI_METRIC ingestion (always marked MEASURED, with benefit amount limit)
  const payload = parsed.data;
  if (payload.metricType === "BENEFIT") {
    const cap = maxBenefitAmount ?? DEFAULT_MAX_BENEFIT_AMOUNT;
    if (payload.amount > cap) {
      return NextResponse.json(
        { error: `Benefit amount ${payload.amount} exceeds telemetry key limit of ${cap}.` },
        { status: 400 },
      );
    }
  }

  const result = await prisma.$transaction(async (tx) => {
    if (payload.metricType === "COST") {
      const category = (Object.values(CostCategory).includes(payload.category as CostCategory)
        ? payload.category
        : "INFERENCE_COMPUTE") as CostCategory;

      const cost = await tx.costItem.create({
        data: {
          assetId: asset.id,
          category,
          description: `[Telemetry] ${payload.description}`,
          amount: payload.amount,
          currency: payload.currency,
          quarter: payload.quarter,
          isRecurring: false,
        },
      });
      await writeAuditLog(tx, {
        actorId,
        actorEmail,
        action: "TELEMETRY_ROI_COST",
        entityType: "COST_ITEM",
        entityId: cost.id,
        afterState: { assetCode: asset.assetCode, amount: cost.amount, currency: cost.currency, quarter: cost.quarter },
      });
      const budgetCheck = await checkQuarterlyBudgetAndAlert(tx, {
        assetId: asset.id,
        assetCode: asset.assetCode,
        quarter: payload.quarter,
        quarterlyBudgetAmount: asset.quarterlyBudgetAmount,
        quarterlyBudgetCurrency: asset.quarterlyBudgetCurrency,
      });
      return {
        costItem: cost,
        budgetCheck: { spent: budgetCheck.spent, utilizationPct: budgetCheck.utilizationPct },
        alertPayload: budgetCheck.alertPayload,
      };
    }

    const category = (Object.values(BenefitCategory).includes(payload.category as BenefitCategory)
      ? payload.category
      : "PRODUCTIVITY_HOURS") as BenefitCategory;

    const benefit = await tx.benefitItem.create({
      data: {
        assetId: asset.id,
        category,
        description: `[Telemetry] ${payload.description}`,
        plannedAmount: payload.amount,
        actualAmount: payload.amount,
        currency: payload.currency,
        quarter: payload.quarter,
        confidence: "MEASURED",
        methodologyNote: "Automatically ingested as Measured telemetry.",
      },
    });
    await writeAuditLog(tx, {
      actorId,
      actorEmail,
      action: "TELEMETRY_ROI_BENEFIT",
      entityType: "BENEFIT_ITEM",
      entityId: benefit.id,
      afterState: {
        assetCode: asset.assetCode,
        actualAmount: benefit.actualAmount,
        currency: benefit.currency,
        confidence: "MEASURED",
      },
    });
    return { benefitItem: benefit, alertPayload: null as DispatchAlertInput | null };
  });

  if (result.alertPayload) {
    await dispatchAlert(prisma, result.alertPayload);
  }

  return NextResponse.json(
    {
      status: "ingested",
      ...("costItem" in result
        ? { costItem: result.costItem, budgetCheck: result.budgetCheck }
        : { benefitItem: result.benefitItem }),
    },
    { status: 201 },
  );
}
