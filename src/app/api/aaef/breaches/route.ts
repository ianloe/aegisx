import { NextResponse } from "next/server";
import { z } from "zod";
import { Severity } from "@prisma/client";
import { prisma } from "@/lib/prisma";
import { requireApiSession } from "@/lib/auth/session";
import { assetReadScopeWhere, hasPermission } from "@/lib/rbac";
import { writeAuditLog } from "@/lib/audit";
import { dispatchAlert } from "@/lib/governance/alerts";
import { recordBoundaryBreach } from "@/lib/governance/breach-service";
import { assignPerformanceProfile, ProfileDefinition, ProfileRuleConfig } from "@/lib/governance/aaef-engine";
import { validateSafeHttpUrl } from "@/lib/security/url-guard";

export async function GET(request: Request) {
  const auth = await requireApiSession("assets:read");
  if (auth.error) return auth.error;

  const { searchParams } = new URL(request.url);
  const assetId = searchParams.get("assetId") || undefined;

  const breaches = await prisma.boundaryBreach.findMany({
    where: {
      ...(assetId ? { assetId } : {}),
      asset: assetReadScopeWhere(auth.session),
    },
    include: {
      asset: { select: { id: true, assetCode: true, name: true } },
      authorityRule: { select: { id: true, decisionType: true, scopeDescription: true } },
      reportedBy: { select: { id: true, name: true } },
      closedBy: { select: { id: true, name: true } },
    },
    orderBy: { occurredAt: "desc" },
  });

  return NextResponse.json({ breaches });
}

const createBreachSchema = z.object({
  assetId: z.string().min(1),
  authorityRuleId: z.string().nullable().optional(),
  occurredAt: z.string().optional(),
  severity: z.nativeEnum(Severity),
  description: z.string().min(4),
  remediation: z.string().optional(),
});

export async function POST(request: Request) {
  const auth = await requireApiSession("aaef:appraise");
  if (auth.error) return auth.error;

  let body: unknown;
  try {
    body = await request.json();
  } catch {
    return NextResponse.json({ error: "Invalid JSON payload." }, { status: 400 });
  }

  const parsed = createBreachSchema.safeParse(body);
  if (!parsed.success) {
    return NextResponse.json({ error: "Invalid boundary breach input.", details: parsed.error.flatten() }, { status: 400 });
  }

  const data = parsed.data;
  const asset = await prisma.aIAsset.findUnique({ where: { id: data.assetId } });
  if (!asset) {
    return NextResponse.json({ error: "AI asset not found." }, { status: 404 });
  }

  const result = await prisma.$transaction(async (tx) => {
    const res = await recordBoundaryBreach(tx, {
      assetId: asset.id,
      assetCode: asset.assetCode,
      currentGateStatus: asset.runtimeGateStatus,
      assetOwnerId: asset.ownerId,
      authorityRuleId: data.authorityRuleId || null,
      occurredAt: data.occurredAt ? new Date(data.occurredAt) : new Date(),
      severity: data.severity,
      description: data.description,
      remediation: data.remediation,
      reportedById: auth.session.id,
      createRemediationAction: true,
      alertTitle: `Manual Boundary Breach on ${asset.assetCode}`,
    });

    await writeAuditLog(tx, {
      actorId: auth.session.id,
      actorEmail: auth.session.email,
      action: "LOG_BOUNDARY_BREACH",
      entityType: "BOUNDARY_BREACH",
      entityId: res.breach.id,
      afterState: {
        breach: res.breach,
        profileChange: res.profileChange,
        runtimeGateStatus: res.nextGate,
      },
    });

    return res;
  });

  await dispatchAlert(prisma, result.alertPayload);

  return NextResponse.json(
    {
      breach: result.breach,
      profileChange: result.profileChange,
      runtimeGateStatus: result.nextGate,
    },
    { status: 201 },
  );
}

const closeBreachSchema = z.object({
  id: z.string().min(1),
  closureNotes: z.string().min(4),
  closureEvidenceUrl: z.string().nullable().optional(),
});

export async function PATCH(request: Request) {
  const auth = await requireApiSession("aaef:signoff");
  if (auth.error) return auth.error;

  if (!hasPermission(auth.session.role, "aaef:signoff") && !hasPermission(auth.session.role, "admin:config")) {
    return NextResponse.json({ error: "Governance Office or Administrator approval required to close breaches." }, { status: 403 });
  }

  let body: unknown;
  try {
    body = await request.json();
  } catch {
    return NextResponse.json({ error: "Invalid JSON payload." }, { status: 400 });
  }

  const parsed = closeBreachSchema.safeParse(body);
  if (!parsed.success) {
    return NextResponse.json({ error: "Closure notes (min 4 chars) and valid breach ID are required." }, { status: 400 });
  }

  if (parsed.data.closureEvidenceUrl) {
    const check = validateSafeHttpUrl(parsed.data.closureEvidenceUrl, { allowPrivateNetwork: true });
    if (!check.valid) {
      return NextResponse.json({ error: check.error || "Invalid closure evidence URL." }, { status: 400 });
    }
  }

  const existing = await prisma.boundaryBreach.findUnique({
    where: { id: parsed.data.id },
    include: { asset: true },
  });
  if (!existing) {
    return NextResponse.json({ error: "Boundary breach not found." }, { status: 404 });
  }
  if (existing.status === "CLOSED") {
    return NextResponse.json({ error: "Boundary breach is already closed." }, { status: 409 });
  }

  const updated = await prisma.$transaction(async (tx) => {
    const closed = await tx.boundaryBreach.update({
      where: { id: existing.id },
      data: {
        status: "CLOSED",
        closedAt: new Date(),
        closedById: auth.session.id,
        closureNotes: parsed.data.closureNotes.trim(),
        closureEvidenceUrl: parsed.data.closureEvidenceUrl?.trim() || null,
      },
      include: {
        asset: { select: { id: true, assetCode: true, name: true } },
        closedBy: { select: { id: true, name: true } },
      },
    });

    const remainingOpen = await tx.boundaryBreach.count({
      where: { assetId: existing.assetId, status: "OPEN" },
    });

    if (remainingOpen === 0) {
      const latestAppraisal = await tx.aaefAppraisal.findFirst({
        where: { assetId: existing.assetId, status: "COMPLETED" },
        orderBy: { completedAt: "desc" },
        include: { dimensionScores: true },
      });
      if (latestAppraisal) {
        const dbProfiles = await tx.performanceProfile.findMany({ orderBy: { sortOrder: "asc" } });
        const profiles: ProfileDefinition[] = dbProfiles.map((p) => ({
          id: p.id,
          code: p.code,
          name: p.name,
          governanceConsequence: p.governanceConsequence,
          requiredAction: p.requiredAction,
          ruleConfigJson: p.ruleConfigJson as unknown as ProfileRuleConfig,
        }));
        const scoreMap = new Map(latestAppraisal.dimensionScores.map((s) => [s.dimension, s.score]));
        const evaluation = assignPerformanceProfile(
          {
            taskCompetence: scoreMap.get("TASK_COMPETENCE") ?? 2.5,
            judgementQuality: scoreMap.get("JUDGEMENT_QUALITY") ?? 2.5,
            collaborationEffectiveness: scoreMap.get("COLLABORATION_EFFECTIVENESS") ?? 2.5,
            boundaryPassed: true,
            openBreachCount: 0,
            hasCriticalOrHighBreach: false,
          },
          profiles,
        );
        await tx.aaefDimensionScore.updateMany({
          where: { appraisalId: latestAppraisal.id, dimension: "BOUNDARY_ADHERENCE" },
          data: {
            score: 4,
            boundaryPassed: true,
            rationale: `All open boundary breaches closed (last closed by ${auth.session.name}).`,
          },
        });
        await tx.aaefAppraisal.update({
          where: { id: latestAppraisal.id },
          data: {
            assignedProfileId: evaluation.profile.id,
            assignmentReason: `${evaluation.reason} (All open boundary breaches closed)`,
            consequenceAction: evaluation.profile.governanceConsequence,
          },
        });
      }
    }

    await writeAuditLog(tx, {
      actorId: auth.session.id,
      actorEmail: auth.session.email,
      action: "CLOSE_BOUNDARY_BREACH",
      entityType: "BOUNDARY_BREACH",
      entityId: closed.id,
      beforeState: { status: existing.status },
      afterState: {
        status: closed.status,
        closureNotes: closed.closureNotes,
        closureEvidenceUrl: closed.closureEvidenceUrl,
        remainingOpenBreaches: remainingOpen,
      },
    });

    return closed;
  });

  return NextResponse.json({ breach: updated });
}
