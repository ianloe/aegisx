import { RoleCode } from "@prisma/client";
import { prisma } from "@/lib/prisma";
import { requirePageSession } from "@/lib/auth/session";
import { canAccessAssetForRead, hasPermission } from "@/lib/rbac";
import { resolveEvidenceAsset } from "@/lib/auth/evidence-scope";
import { EvidenceActionsClient } from "@/components/evidence/EvidenceActionsClient";

export const dynamic = "force-dynamic";

export default async function EvidencePage() {
  const session = await requirePageSession();
  const role = session.role as RoleCode;

  const [actions, evidenceItems, assets, users] = await Promise.all([
    prisma.action.findMany({
      include: {
        asset: { select: { id: true, assetCode: true, name: true, ownerId: true, overseerId: true, businessUnitId: true } },
        owner: { select: { id: true, name: true } },
      },
      orderBy: { dueDate: "asc" },
    }),
    prisma.evidence.findMany({
      include: { uploadedBy: { select: { name: true } } },
      orderBy: { createdAt: "desc" },
    }),
    prisma.aIAsset.findMany({
      select: { id: true, assetCode: true, name: true, ownerId: true, overseerId: true, businessUnitId: true },
      orderBy: { assetCode: "asc" },
    }),
    prisma.user.findMany({
      where: { isActive: true },
      select: { id: true, name: true },
      orderBy: { name: "asc" },
    }),
  ]);

  const scopedAssets = assets.filter((a) => canAccessAssetForRead(session, a));
  const scopedActions =
    role === "ASSET_OWNER"
      ? actions.filter((a) => a.ownerId === session.id || (a.asset && canAccessAssetForRead(session, a.asset)))
      : actions;

  let scopedEvidence = evidenceItems;
  if (role === "ASSET_OWNER") {
    scopedEvidence = [];
    for (const ev of evidenceItems) {
      const targetAsset = await resolveEvidenceAsset(ev.entityType, ev.entityId);
      if (targetAsset && canAccessAssetForRead(session, targetAsset)) {
        scopedEvidence.push(ev);
      }
    }
  }

  return (
    <EvidenceActionsClient
      actions={scopedActions.map((a) => ({ ...a, dueDate: a.dueDate.toISOString() }))}
      evidenceItems={scopedEvidence.map((e) => ({ ...e, createdAt: e.createdAt.toISOString() }))}
      assets={scopedAssets}
      users={users}
      canWriteActions={hasPermission(role, "actions:write")}
      canWriteEvidence={hasPermission(role, "evidence:write")}
    />
  );
}
