import { RoleCode } from "@prisma/client";
import { prisma } from "@/lib/prisma";
import { requirePageSession } from "@/lib/auth/session";
import { assetReadScopeWhere, canAccessAssetForRead, hasPermission } from "@/lib/rbac";
import { RiskClient } from "@/components/risks/RiskClient";
import { DEFAULT_RISK_APPETITE, RiskAppetiteThresholds } from "@/lib/governance/risk-scoring";

export const dynamic = "force-dynamic";

export default async function RisksPage() {
  const session = await requirePageSession();
  const role = session.role as RoleCode;
  const assetWhere = assetReadScopeWhere(session);

  const [risks, controls, frameworks, incidents, assets, users, appetiteCfg] = await Promise.all([
    prisma.risk.findMany({
      where: { asset: assetWhere },
      include: {
        asset: {
          select: {
            id: true,
            assetCode: true,
            name: true,
            ownerId: true,
            overseerId: true,
            businessUnitId: true,
            businessUnit: { select: { id: true, name: true } },
          },
        },
        owner: { select: { id: true, name: true } },
        controls: { include: { control: { select: { id: true, controlCode: true, title: true } } } },
      },
      orderBy: { riskCode: "asc" },
    }),
    prisma.control.findMany({
      where:
        role === "ASSET_OWNER"
          ? {
              OR: [
                { ownerId: session.id },
                { risks: { some: { risk: { asset: assetWhere } } } },
              ],
            }
          : undefined,
      include: {
        owner: { select: { name: true } },
        mappings: {
          include: {
            requirement: {
              include: { framework: { select: { id: true, code: true, name: true } } },
            },
          },
        },
      },
      orderBy: { controlCode: "asc" },
    }),
    prisma.framework.findMany({
      include: { requirements: { orderBy: { code: "asc" } } },
      orderBy: { code: "asc" },
    }),
    prisma.incident.findMany({
      where: { asset: assetWhere },
      include: {
        asset: { select: { id: true, assetCode: true, name: true, ownerId: true, overseerId: true, businessUnitId: true } },
        risk: { select: { id: true, riskCode: true, title: true } },
      },
      orderBy: { occurredAt: "desc" },
    }),
    prisma.aIAsset.findMany({
      where: assetWhere,
      select: { id: true, assetCode: true, name: true, ownerId: true, overseerId: true, businessUnitId: true },
      orderBy: { assetCode: "asc" },
    }),
    prisma.user.findMany({
      where: { isActive: true },
      select: { id: true, name: true },
      orderBy: { name: "asc" },
    }),
    prisma.governanceConfig.findUnique({ where: { key: "RISK_APPETITE" } }),
  ]);

  const appetite: RiskAppetiteThresholds = {
    ...DEFAULT_RISK_APPETITE,
    ...((appetiteCfg?.valueJson as unknown as Partial<RiskAppetiteThresholds>) ?? {}),
  };

  const scopedRisks = risks.filter((r) => canAccessAssetForRead(session, r.asset));
  const scopedIncidents = incidents.filter((inc) => canAccessAssetForRead(session, inc.asset));
  const scopedAssets = assets.filter((a) => canAccessAssetForRead(session, a));

  return (
    <RiskClient
      risks={scopedRisks.map((r) => ({ ...r, reviewDate: r.reviewDate.toISOString() }))}
      controls={controls.map((c) => ({
        ...c,
        lastTestedAt: c.lastTestedAt ? c.lastTestedAt.toISOString() : null,
      }))}
      frameworks={frameworks}
      incidents={scopedIncidents.map((inc) => ({ ...inc, occurredAt: inc.occurredAt.toISOString() }))}
      assets={scopedAssets}
      users={users}
      appetite={appetite}
      canWriteRisks={hasPermission(role, "risks:write")}
      canTestControls={hasPermission(role, "controls:test")}
      canWriteIncidents={hasPermission(role, "incidents:write")}
    />
  );
}
