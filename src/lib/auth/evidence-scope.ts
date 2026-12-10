import { prisma } from "@/lib/prisma";

export interface AssetScopeInfo {
  id: string;
  ownerId: string | null;
  overseerId: string | null;
  businessUnitId: string;
}

export async function resolveEvidenceAsset(
  entityType: string,
  entityId: string,
): Promise<AssetScopeInfo | null> {
  const t = entityType.toUpperCase();
  if (t === "ASSET" || t === "AI_ASSET") {
    return prisma.aIAsset.findUnique({
      where: { id: entityId },
      select: { id: true, ownerId: true, overseerId: true, businessUnitId: true },
    });
  }
  if (t === "RISK") {
    const r = await prisma.risk.findUnique({
      where: { id: entityId },
      select: { asset: { select: { id: true, ownerId: true, overseerId: true, businessUnitId: true } } },
    });
    return r?.asset ?? null;
  }
  if (t === "INCIDENT") {
    const inc = await prisma.incident.findUnique({
      where: { id: entityId },
      select: { asset: { select: { id: true, ownerId: true, overseerId: true, businessUnitId: true } } },
    });
    return inc?.asset ?? null;
  }
  if (t === "ACTION") {
    const act = await prisma.action.findUnique({
      where: { id: entityId },
      select: { asset: { select: { id: true, ownerId: true, overseerId: true, businessUnitId: true } } },
    });
    return act?.asset ?? null;
  }
  if (t === "APPRAISAL" || t === "AAEF_APPRAISAL") {
    const app = await prisma.aaefAppraisal.findUnique({
      where: { id: entityId },
      select: { asset: { select: { id: true, ownerId: true, overseerId: true, businessUnitId: true } } },
    });
    return app?.asset ?? null;
  }
  return null;
}
