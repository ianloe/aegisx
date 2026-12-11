import { redirect } from "next/navigation";
import { RoleCode } from "@prisma/client";
import { prisma } from "@/lib/prisma";
import { requirePageSession } from "@/lib/auth/session";
import { hasPermission } from "@/lib/rbac";
import { getSsoConfig } from "@/lib/auth/sso";
import { AI_PROVIDER_CONFIG_KEY, AiProviderConfig, maskAiConfig } from "@/lib/ai/provider-client";
import { ASSET_TYPES_CONFIG_KEY, getAssetTypes, normalizeAssetTypeCode } from "@/lib/governance/asset-types";
import { maskSecretValue } from "@/lib/security/url-guard";
import { decryptSecret } from "@/lib/security/secret-crypto";
import { AdminClient } from "@/components/admin/AdminClient";

export const dynamic = "force-dynamic";

export default async function AdminPage() {
  const session = await requirePageSession();
  const role = session.role as RoleCode;
  if (role !== "ADMIN" && role !== "GOVERNANCE_OFFICE") {
    redirect("/");
  }

  const [configs, criteria, profiles, users, roles, businessUnits, alertRules, telemetryKeys, assets, assetTypes, assetTypeUsage] =
    await Promise.all([
      prisma.governanceConfig.findMany({ orderBy: { key: "asc" } }),
      prisma.frameCriterion.findMany({ orderBy: { sortOrder: "asc" } }),
      prisma.performanceProfile.findMany({ orderBy: { sortOrder: "asc" } }),
      prisma.user.findMany({
        select: {
          id: true,
          email: true,
          name: true,
          isActive: true,
          role: { select: { id: true, code: true, name: true } },
          businessUnit: { select: { id: true, code: true, name: true } },
        },
        orderBy: { name: "asc" },
      }),
      prisma.role.findMany({ orderBy: { name: "asc" } }),
      prisma.businessUnit.findMany({
        include: { _count: { select: { assets: true, users: true } } },
        orderBy: { name: "asc" },
      }),
      prisma.alertRule.findMany({ orderBy: { eventType: "asc" } }),
      prisma.telemetryApiKey.findMany({
        select: { id: true, name: true, keyPrefix: true, isActive: true, lastUsedAt: true, createdAt: true },
        orderBy: { createdAt: "desc" },
      }),
      prisma.aIAsset.findMany({
        select: { id: true, assetCode: true, name: true, assetType: true },
        orderBy: { assetCode: "asc" },
      }),
      getAssetTypes(),
      prisma.aIAsset.groupBy({ by: ["assetType"], _count: { _all: true } }),
    ]);

  const assetTypeCountMap = new Map<string, number>();
  for (const u of assetTypeUsage) {
    const norm = normalizeAssetTypeCode(u.assetType);
    assetTypeCountMap.set(norm, (assetTypeCountMap.get(norm) ?? 0) + u._count._all);
  }
  const configuredAssetTypeCodes = new Set(assetTypes.map((t) => t.code));
  const unlistedAssetTypeAssets = assets.filter(
    (a) => !configuredAssetTypeCodes.has(normalizeAssetTypeCode(a.assetType)),
  );
  const initialAssetTypes = assetTypes.map((t) => ({
    ...t,
    assetCount: assetTypeCountMap.get(t.code) ?? 0,
  }));

  const ssoConfig = getSsoConfig();
  const rawAiCfg = configs.find((c) => c.key === AI_PROVIDER_CONFIG_KEY)?.valueJson as
    | Partial<AiProviderConfig>
    | undefined;
  const initialAiConfig = maskAiConfig(rawAiCfg);

  const canEdit = hasPermission(role, "admin:config");
  const safeAlertRules = canEdit
    ? alertRules.map((r) => ({ ...r, webhookUrl: decryptSecret(r.webhookUrl) || null }))
    : alertRules.map((r) => ({
        ...r,
        webhookUrl: maskSecretValue(decryptSecret(r.webhookUrl)),
        telegramChatId: r.telegramChatId ? "Configured" : null,
      }));

  return (
    <div className="space-y-6">
      <div>
        <h1 className="text-xl font-semibold tracking-tight">Administration &amp; Governance Configuration</h1>
        <p className="text-sm text-muted-foreground">
          Edit scoring rubrics, AAEF profile rules, risk appetite thresholds, financial defaults, business units,
          alerts, telemetry integrations, and user roles without code changes.
        </p>
      </div>

      <AdminClient
        initialConfigs={configs
          .filter((c) => c.key !== AI_PROVIDER_CONFIG_KEY && c.key !== ASSET_TYPES_CONFIG_KEY)
          .map((c) => ({ ...c, valueJson: c.valueJson as Record<string, unknown> }))}
        initialAiConfig={initialAiConfig}
        initialAssetTypes={initialAssetTypes}
        unlistedAssetTypeAssets={unlistedAssetTypeAssets}
        initialCriteria={criteria.map((c) => ({ ...c, rubricJson: c.rubricJson as Record<string, string> }))}
        initialProfiles={profiles.map((p) => ({
          ...p,
          ruleConfigJson: p.ruleConfigJson as Record<string, unknown>,
        }))}
        initialUsers={users}
        roles={roles}
        businessUnits={businessUnits}
        initialAlertRules={safeAlertRules}
        initialTelemetryKeys={telemetryKeys.map((k) => ({
          ...k,
          lastUsedAt: k.lastUsedAt ? k.lastUsedAt.toISOString() : null,
          createdAt: k.createdAt.toISOString(),
        }))}
        assets={assets}
        ssoConfig={ssoConfig}
        canEdit={canEdit}
      />
    </div>
  );
}
