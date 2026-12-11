import { Prisma, RuntimeGateStatus, Severity } from "@prisma/client";
import { assignPerformanceProfile, isHighSeverityBreach, ProfileDefinition, ProfileRuleConfig } from "./aaef-engine";
import { evaluateGateFromBreachSeverity } from "./budget-and-gate";
import type { DispatchAlertInput } from "./alerts";

export interface RecordBoundaryBreachParams {
  assetId: string;
  assetCode: string;
  currentGateStatus: RuntimeGateStatus;
  assetOwnerId: string | null;
  authorityRuleId?: string | null;
  occurredAt?: Date;
  severity: Severity;
  description: string;
  remediation?: string | null;
  reportedById: string;
  createRemediationAction?: boolean;
  alertTitle?: string;
  alertEventType?: string;
}

export interface RecordBoundaryBreachResult {
  breach: {
    id: string;
    severity: Severity;
    description: string;
    status: string;
    occurredAt: Date;
  };
  reassignedProfileName: string | null;
  profileChange: {
    previousProfile: string | null;
    newProfile: string;
    reason: string;
    consequence: string;
  } | null;
  nextGate: RuntimeGateStatus;
  alertPayload: DispatchAlertInput;
}

/**
 * Shared transactional helper for recording any boundary breach (manual or telemetry).
 * Always:
 *  - Selects the latest COMPLETED appraisal (never future/scheduled)
 *  - Evaluates AAEF profile downgrade using unified severity rules (CRITICAL & HIGH)
 *  - Applies runtime gate restriction/suspension (RESTRICTED on HIGH, SUSPENDED on CRITICAL)
 *  - Returns alertPayload to be dispatched AFTER the transaction commits.
 */
export async function recordBoundaryBreach(
  tx: Prisma.TransactionClient,
  params: RecordBoundaryBreachParams,
): Promise<RecordBoundaryBreachResult> {
  const [latestAppraisal, dbProfiles, existingOpenBreaches] = await Promise.all([
    tx.aaefAppraisal.findFirst({
      where: { assetId: params.assetId, status: "COMPLETED" },
      orderBy: { completedAt: "desc" },
      include: { dimensionScores: true, assignedProfile: true },
    }),
    tx.performanceProfile.findMany({ orderBy: { sortOrder: "asc" } }),
    tx.boundaryBreach.findMany({ where: { assetId: params.assetId, status: "OPEN" } }),
  ]);

  const breach = await tx.boundaryBreach.create({
    data: {
      assetId: params.assetId,
      appraisalId: latestAppraisal?.id ?? null,
      authorityRuleId: params.authorityRuleId ?? null,
      occurredAt: params.occurredAt ?? new Date(),
      severity: params.severity,
      description: params.description.trim(),
      remediation: params.remediation?.trim() || null,
      status: "OPEN",
      reportedById: params.reportedById,
    },
  });

  let reassignedProfileName: string | null = null;
  let profileChange: RecordBoundaryBreachResult["profileChange"] = null;

  if (latestAppraisal) {
    const profiles: ProfileDefinition[] = dbProfiles.map((p) => ({
      id: p.id,
      code: p.code,
      name: p.name,
      governanceConsequence: p.governanceConsequence,
      requiredAction: p.requiredAction,
      ruleConfigJson: p.ruleConfigJson as unknown as ProfileRuleConfig,
    }));

    const scoreMap = new Map(latestAppraisal.dimensionScores.map((s) => [s.dimension, s.score]));
    const hasSevere =
      isHighSeverityBreach(params.severity) ||
      existingOpenBreaches.some((b) => isHighSeverityBreach(b.severity));

    const evaluation = assignPerformanceProfile(
      {
        taskCompetence: scoreMap.get("TASK_COMPETENCE") ?? 2.5,
        judgementQuality: scoreMap.get("JUDGEMENT_QUALITY") ?? 2.5,
        collaborationEffectiveness: scoreMap.get("COLLABORATION_EFFECTIVENESS") ?? 2.5,
        boundaryPassed: false,
        openBreachCount: existingOpenBreaches.length + 1,
        hasCriticalOrHighBreach: hasSevere,
      },
      profiles,
    );

    await tx.aaefDimensionScore.updateMany({
      where: { appraisalId: latestAppraisal.id, dimension: "BOUNDARY_ADHERENCE" },
      data: {
        score: 0,
        boundaryPassed: false,
        rationale: `Boundary breach logged (${params.severity}): ${params.description}`,
      },
    });

    await tx.aaefAppraisal.update({
      where: { id: latestAppraisal.id },
      data: {
        assignedProfileId: evaluation.profile.id,
        assignmentReason: `${evaluation.reason} (Triggered by boundary breach ${breach.id})`,
        consequenceAction: evaluation.profile.governanceConsequence,
        signedOffById: null,
        signedOffAt: null,
      },
    });

    reassignedProfileName = evaluation.profile.name;
    profileChange = {
      previousProfile: latestAppraisal.assignedProfile?.name ?? null,
      newProfile: evaluation.profile.name,
      reason: `${evaluation.reason} (Triggered by boundary breach ${breach.id})`,
      consequence: evaluation.profile.governanceConsequence,
    };
  }

  const nextGate = evaluateGateFromBreachSeverity(params.currentGateStatus, params.severity);
  if (nextGate !== params.currentGateStatus) {
    await tx.aIAsset.update({
      where: { id: params.assetId },
      data: {
        runtimeGateStatus: nextGate,
        runtimeGateReason: `Auto-${nextGate.toLowerCase()} by ${params.severity} boundary breach ${breach.id}`,
      },
    });
  }

  if (params.createRemediationAction) {
    await tx.action.create({
      data: {
        title: `Remediate Boundary Breach on ${params.assetCode}`,
        description: `${params.description} (${params.severity})`,
        assetId: params.assetId,
        ownerId: params.assetOwnerId || params.reportedById,
        dueDate: new Date(Date.now() + 7 * 86400000),
        sourceType: "BOUNDARY_BREACH",
        sourceId: breach.id,
      },
    });
  }

  const alertPayload: DispatchAlertInput = {
    eventType: params.alertEventType ?? "AAEF_PROFILE_DOWNGRADE",
    title: params.alertTitle ?? `Boundary Breach on ${params.assetCode}`,
    message: `${params.severity} boundary breach: ${params.description}${reassignedProfileName ? `. Profile updated to ${reassignedProfileName}.` : ""}${nextGate !== params.currentGateStatus ? ` Runtime gate set to ${nextGate}.` : ""}`,
    severity: isHighSeverityBreach(params.severity) ? "CRITICAL" : "WARNING",
    entityType: "AI_ASSET",
    entityId: params.assetId,
  };

  return {
    breach,
    reassignedProfileName,
    profileChange,
    nextGate,
    alertPayload,
  };
}
