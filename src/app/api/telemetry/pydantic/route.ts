import crypto from "crypto";
import { NextResponse } from "next/server";
import { CostCategory } from "@prisma/client";
import { prisma } from "@/lib/prisma";
import { getSession } from "@/lib/auth/session";
import { hasPermission } from "@/lib/rbac";
import { writeAuditLog } from "@/lib/audit";
import { dispatchAlert, DispatchAlertInput } from "@/lib/governance/alerts";
import { normalizePydanticTelemetry } from "@/lib/governance/pydantic-telemetry";
import { recordBoundaryBreach } from "@/lib/governance/breach-service";

function hashToken(raw: string): string {
  return crypto.createHash("sha256").update(raw).digest("hex");
}

async function authenticateTelemetryRequest(request: Request): Promise<{
  actorId: string;
  actorEmail: string;
  keyId: string | null;
  allowedAssetCodes: string[];
} | null> {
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
      return null;
    }
    return {
      actorId: keyRecord.createdBy.id,
      actorEmail: `telemetry:${keyRecord.keyPrefix}`,
      keyId: keyRecord.id,
      allowedAssetCodes: keyRecord.allowedAssetCodes,
    };
  }

  const session = await getSession();
  if (!session || !hasPermission(session.role, "admin:config")) return null;
  return {
    actorId: session.id,
    actorEmail: session.email,
    keyId: null,
    allowedAssetCodes: [],
  };
}

export async function POST(request: Request) {
  const auth = await authenticateTelemetryRequest(request);
  if (!auth) {
    return NextResponse.json(
      { error: "Valid Bearer telemetry API key or Administrator session required." },
      { status: 401 },
    );
  }

  let body: unknown;
  try {
    body = await request.json();
  } catch {
    return NextResponse.json({ error: "Invalid JSON payload." }, { status: 400 });
  }

  const url = new URL(request.url);
  const queryAssetCode = url.searchParams.get("assetCode");
  const events = normalizePydanticTelemetry(body, queryAssetCode);

  if (events.length === 0) {
    return NextResponse.json(
      {
        error:
          "No valid PydanticAI or OTLP telemetry events found. Provide assetCode in the payload, aegis.asset_code in OTLP attributes, or ?assetCode= in the query string.",
      },
      { status: 400 },
    );
  }

  if (auth.allowedAssetCodes.length > 0) {
    const disallowed = events.find((e) => !auth.allowedAssetCodes.includes(e.assetCode));
    if (disallowed) {
      return NextResponse.json(
        { error: `Telemetry API key is not scoped for asset "${disallowed.assetCode}".` },
        { status: 403 },
      );
    }
  }

  if (auth.keyId) {
    await prisma.telemetryApiKey.update({
      where: { id: auth.keyId },
      data: { lastUsedAt: new Date() },
    });
  }

  const results: Array<{
    assetCode: string;
    agentName: string;
    status: "ok" | "breach";
    costItemId?: string;
    breachId?: string;
    reassignedProfileName?: string | null;
    runtimeGateStatus?: string;
  }> = [];
  const missingAssets: string[] = [];
  const pendingAlerts: DispatchAlertInput[] = [];

  for (const ev of events) {
    const asset = await prisma.aIAsset.findUnique({ where: { assetCode: ev.assetCode } });
    if (!asset) {
      missingAssets.push(ev.assetCode);
      continue;
    }

    const txResult = await prisma.$transaction(async (tx) => {
      let costItemId: string | undefined;
      let breachId: string | undefined;
      let reassignedProfileName: string | null = null;
      let nextGate = asset.runtimeGateStatus;
      let alertPayload: DispatchAlertInput | null = null;

      if (ev.costAmount != null && ev.costAmount > 0) {
        const cost = await tx.costItem.create({
          data: {
            assetId: asset.id,
            category: CostCategory.INFERENCE_COMPUTE,
            description: `[Telemetry: ${ev.source}] ${ev.agentName} (${ev.model || "unknown model"}, ${ev.totalTokens} tokens)`,
            amount: ev.costAmount,
            currency: ev.currency,
            quarter: ev.quarter,
            isRecurring: false,
          },
        });
        costItemId = cost.id;
      }

      if (ev.status === "breach") {
        const breachRes = await recordBoundaryBreach(tx, {
          assetId: asset.id,
          assetCode: asset.assetCode,
          currentGateStatus: asset.runtimeGateStatus,
          assetOwnerId: asset.ownerId,
          severity: ev.breachSeverity,
          description: ev.breachReason || `Pydantic agent ${ev.agentName} reported a boundary/runtime error.`,
          remediation: `Automated ${ev.source} telemetry alert (${ev.agentName}): awaiting investigation.`,
          reportedById: auth.actorId,
          alertTitle: `Pydantic Telemetry Breach on ${asset.assetCode}`,
        });
        breachId = breachRes.breach.id;
        reassignedProfileName = breachRes.reassignedProfileName;
        nextGate = breachRes.nextGate;
        alertPayload = breachRes.alertPayload;
      }

      await writeAuditLog(tx, {
        actorId: auth.actorId,
        actorEmail: auth.actorEmail,
        action: ev.status === "breach" ? "TELEMETRY_PYDANTIC_BREACH" : "TELEMETRY_PYDANTIC_RUN",
        entityType: "AI_ASSET",
        entityId: asset.id,
        afterState: {
          source: ev.source,
          assetCode: asset.assetCode,
          agentName: ev.agentName,
          model: ev.model,
          requests: ev.requests,
          requestTokens: ev.requestTokens,
          responseTokens: ev.responseTokens,
          totalTokens: ev.totalTokens,
          costAmount: ev.costAmount,
          currency: ev.currency,
          durationMs: ev.durationMs,
          toolCalls: ev.toolCalls,
          breachId,
          costItemId,
          reassignedProfileName,
          runtimeGateStatus: nextGate,
        },
      });

      return {
        row: {
          assetCode: asset.assetCode,
          agentName: ev.agentName,
          status: ev.status,
          costItemId,
          breachId,
          reassignedProfileName,
          runtimeGateStatus: nextGate,
        },
        alertPayload,
      };
    });

    results.push(txResult.row);
    if (txResult.alertPayload) {
      pendingAlerts.push(txResult.alertPayload);
    }
  }

  for (const alert of pendingAlerts) {
    await dispatchAlert(prisma, alert);
  }

  if (results.length === 0 && missingAssets.length > 0) {
    return NextResponse.json(
      { error: `Asset "${missingAssets[0]}" not found.`, missingAssets },
      { status: 404 },
    );
  }

  return NextResponse.json(
    {
      status: "ingested",
      processed: results.length,
      breachesCreated: results.filter((r) => Boolean(r.breachId)).length,
      costItemsCreated: results.filter((r) => Boolean(r.costItemId)).length,
      missingAssets,
      results,
    },
    { status: 201 },
  );
}
