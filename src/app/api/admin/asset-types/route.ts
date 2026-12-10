import { NextResponse } from "next/server";
import { z } from "zod";
import { prisma } from "@/lib/prisma";
import { requireApiSession } from "@/lib/auth/session";
import { writeAuditLog } from "@/lib/audit";
import {
  ASSET_TYPES_CONFIG_KEY,
  AssetTypeOption,
  getAssetTypes,
  normalizeAssetTypeCode,
} from "@/lib/governance/asset-types";

async function saveAssetTypesList(
  items: AssetTypeOption[],
  actorId: string,
  actorEmail: string,
  action: string,
) {
  await prisma.governanceConfig.upsert({
    where: { key: ASSET_TYPES_CONFIG_KEY },
    update: {
      valueJson: { items } as unknown as object,
      description: "Configurable AI Asset Types shown in the AI Asset Register",
      updatedById: actorId,
    },
    create: {
      key: ASSET_TYPES_CONFIG_KEY,
      valueJson: { items } as unknown as object,
      description: "Configurable AI Asset Types shown in the AI Asset Register",
      updatedById: actorId,
    },
  });

  await writeAuditLog(prisma, {
    actorId,
    actorEmail,
    action,
    entityType: "GOVERNANCE_CONFIG",
    entityId: ASSET_TYPES_CONFIG_KEY,
    afterState: { items },
  });
}

export async function GET() {
  const auth = await requireApiSession("assets:read");
  if (auth.error) return auth.error;

  const [assetTypes, usageCounts] = await Promise.all([
    getAssetTypes(),
    prisma.aIAsset.groupBy({
      by: ["assetType"],
      _count: { _all: true },
    }),
  ]);

  const countMap = new Map(usageCounts.map((u) => [u.assetType, u._count._all]));
  return NextResponse.json({
    assetTypes: assetTypes.map((t) => ({
      ...t,
      assetCount: countMap.get(t.code) ?? 0,
    })),
  });
}

const createSchema = z.object({
  code: z.string().trim().min(2).max(64),
  label: z.string().trim().min(2).max(80),
});

export async function POST(request: Request) {
  const auth = await requireApiSession("admin:config");
  if (auth.error) return auth.error;

  const body = await request.json();
  const parsed = createSchema.safeParse(body);
  if (!parsed.success) {
    return NextResponse.json({ error: "Provide a valid code and label." }, { status: 400 });
  }

  const code = normalizeAssetTypeCode(parsed.data.code);
  const label = parsed.data.label.trim();
  if (!code) {
    return NextResponse.json({ error: "Asset type code must contain letters or digits." }, { status: 400 });
  }

  const current = await getAssetTypes();
  if (current.some((t) => t.code === code)) {
    return NextResponse.json({ error: `Asset type "${code}" already exists.` }, { status: 409 });
  }

  const next = [...current, { code, label }];
  await saveAssetTypesList(next, auth.session.id, auth.session.email, "CREATE_ASSET_TYPE");
  return NextResponse.json({ assetType: { code, label, assetCount: 0 }, assetTypes: next }, { status: 201 });
}

const updateSchema = z.object({
  code: z.string().trim().min(1),
  label: z.string().trim().min(2).max(80),
});

export async function PATCH(request: Request) {
  const auth = await requireApiSession("admin:config");
  if (auth.error) return auth.error;

  const body = await request.json();
  const parsed = updateSchema.safeParse(body);
  if (!parsed.success) {
    return NextResponse.json({ error: "Provide a valid code and label." }, { status: 400 });
  }

  const code = normalizeAssetTypeCode(parsed.data.code);
  const label = parsed.data.label.trim();
  const current = await getAssetTypes();
  if (!current.some((t) => t.code === code)) {
    return NextResponse.json({ error: `Asset type "${code}" not found.` }, { status: 404 });
  }

  const next = current.map((t) => (t.code === code ? { ...t, label } : t));
  await saveAssetTypesList(next, auth.session.id, auth.session.email, "UPDATE_ASSET_TYPE");
  return NextResponse.json({ assetType: { code, label }, assetTypes: next });
}

export async function DELETE(request: Request) {
  const auth = await requireApiSession("admin:config");
  if (auth.error) return auth.error;

  const { searchParams } = new URL(request.url);
  const rawCode = searchParams.get("code") || "";
  const code = normalizeAssetTypeCode(rawCode);
  if (!code) {
    return NextResponse.json({ error: "Asset type code is required." }, { status: 400 });
  }

  const inUseCount = await prisma.aIAsset.count({ where: { assetType: code } });
  if (inUseCount > 0) {
    return NextResponse.json(
      { error: `Cannot remove "${code}" because ${inUseCount} AI asset(s) use it.` },
      { status: 409 },
    );
  }

  const current = await getAssetTypes();
  if (current.length <= 1) {
    return NextResponse.json({ error: "At least one asset type must remain." }, { status: 400 });
  }

  const next = current.filter((t) => t.code !== code);
  await saveAssetTypesList(next, auth.session.id, auth.session.email, "DELETE_ASSET_TYPE");
  return NextResponse.json({ assetTypes: next });
}
