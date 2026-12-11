import { NextResponse } from "next/server";
import { z } from "zod";
import {
  AutonomyLevel,
  DataSensitivity,
  LifecycleStage,
  SourcingType,
} from "@prisma/client";
import { prisma } from "@/lib/prisma";
import { requireApiSession } from "@/lib/auth/session";
import { canAccessAssetForRead } from "@/lib/rbac";
import { writeAuditLog } from "@/lib/audit";
import { getAssetTypes, normalizeAssetTypeCode } from "@/lib/governance/asset-types";

export async function GET(request: Request) {
  const auth = await requireApiSession("assets:read");
  if (auth.error) return auth.error;

  const { searchParams } = new URL(request.url);
  const businessUnitId = searchParams.get("businessUnitId") || undefined;
  const country = searchParams.get("country") || undefined;
  const lifecycleStage = searchParams.get("lifecycleStage") as LifecycleStage | null;
  const autonomyLevel = searchParams.get("autonomyLevel") as AutonomyLevel | null;
  const sourcingType = searchParams.get("sourcingType") as SourcingType | null;
  const isAgentParam = searchParams.get("isAgent");
  const q = searchParams.get("q")?.trim();

  const assets = await prisma.aIAsset.findMany({
    where: {
      ...(businessUnitId ? { businessUnitId } : {}),
      ...(country ? { country } : {}),
      ...(lifecycleStage ? { lifecycleStage } : {}),
      ...(autonomyLevel ? { autonomyLevel } : {}),
      ...(sourcingType ? { sourcingType } : {}),
      ...(isAgentParam === "true" ? { isAgent: true } : isAgentParam === "false" ? { isAgent: false } : {}),
      ...(q
        ? {
            OR: [
              { name: { contains: q, mode: "insensitive" } },
              { assetCode: { contains: q, mode: "insensitive" } },
              { description: { contains: q, mode: "insensitive" } },
              { vendorName: { contains: q, mode: "insensitive" } },
            ],
          }
        : {}),
    },
    include: {
      businessUnit: { select: { id: true, code: true, name: true, country: true } },
      owner: { select: { id: true, name: true, email: true } },
      overseer: { select: { id: true, name: true, email: true } },
      frameAssessments: { orderBy: { assessedAt: "desc" }, take: 1, select: { id: true, overallScore: true, assessedAt: true } },
      aaefAppraisals: {
        where: { status: "COMPLETED" },
        orderBy: { completedAt: "desc" },
        take: 1,
        include: { assignedProfile: { select: { code: true, name: true } } },
      },
      _count: { select: { risks: true, incidents: true } },
    },
    orderBy: { assetCode: "asc" },
  });

  return NextResponse.json({
    assets: assets.filter((a) => canAccessAssetForRead(auth.session, a)),
  });
}

const createAssetSchema = z.object({
  assetCode: z.string().min(2).optional(),
  name: z.string().min(2),
  description: z.string().min(4),
  assetType: z.string().trim().min(2).max(64),
  businessUnitId: z.string().min(1),
  country: z.string().min(2),
  ownerId: z.string().nullable().optional(),
  overseerId: z.string().nullable().optional(),
  escalationPath: z.string().nullable().optional(),
  lifecycleStage: z.nativeEnum(LifecycleStage),
  autonomyLevel: z.nativeEnum(AutonomyLevel),
  dataSensitivity: z.nativeEnum(DataSensitivity),
  jurisdictions: z.array(z.string()).default(["Singapore"]),
  sourcingType: z.nativeEnum(SourcingType),
  vendorName: z.string().nullable().optional(),
  isAgent: z.boolean().default(false),
});

export async function POST(request: Request) {
  const auth = await requireApiSession("assets:write");
  if (auth.error) return auth.error;

  const body = await request.json();
  const parsed = createAssetSchema.safeParse(body);
  if (!parsed.success) {
    return NextResponse.json({ error: "Invalid AI asset input.", details: parsed.error.flatten() }, { status: 400 });
  }

  const data = parsed.data;
  const normalizedAssetType = normalizeAssetTypeCode(data.assetType);
  const configuredTypes = await getAssetTypes();
  if (!normalizedAssetType || !configuredTypes.some((t) => t.code === normalizedAssetType)) {
    return NextResponse.json(
      { error: `Invalid assetType "${data.assetType}". Choose one of the configured AI asset types.` },
      { status: 400 },
    );
  }
  if (auth.session.role === "ASSET_OWNER") {
    if (!auth.session.businessUnitId || data.businessUnitId !== auth.session.businessUnitId) {
      return NextResponse.json(
        { error: "Asset Owners can only create assets within their assigned business unit." },
        { status: 403 },
      );
    }
  }
  const effectiveOwnerId = auth.session.role === "ASSET_OWNER" ? auth.session.id : data.ownerId || null;
  if (!effectiveOwnerId) {
    return NextResponse.json(
      { error: "An Accountable Owner (ownerId) is required when registering an AI asset." },
      { status: 400 },
    );
  }
  if (data.overseerId && effectiveOwnerId && data.overseerId === effectiveOwnerId) {
    return NextResponse.json(
      { error: "The Accountable Owner and Human Overseer must be distinct individuals." },
      { status: 400 },
    );
  }

  let assetCode = data.assetCode?.trim();
  if (!assetCode) {
    const seqRows = await prisma.$queryRaw<Array<{ n: number }>>`SELECT nextval('asset_code_seq')::int AS n`;
    const nextNum = seqRows[0]?.n ?? 1;
    assetCode = `AI-${String(nextNum).padStart(3, "0")}`;
  }

  const existing = await prisma.aIAsset.findUnique({ where: { assetCode } });
  if (existing) {
    return NextResponse.json({ error: `Asset code ${assetCode} already exists.` }, { status: 409 });
  }

  const created = await prisma.$transaction(async (tx) => {
    const asset = await tx.aIAsset.create({
      data: {
        assetCode,
        name: data.name.trim(),
        description: data.description.trim(),
        assetType: normalizedAssetType,
        businessUnitId: data.businessUnitId,
        country: data.country.trim(),
        ownerId: effectiveOwnerId,
        overseerId: data.overseerId || null,
        escalationPath: data.escalationPath || null,
        rolesLastReviewedAt: effectiveOwnerId ? new Date() : null,
        lifecycleStage:
          auth.session.role === "ADMIN" || auth.session.role === "GOVERNANCE_OFFICE"
            ? data.lifecycleStage
            : LifecycleStage.IDEA,
        autonomyLevel:
          auth.session.role === "ADMIN" || auth.session.role === "GOVERNANCE_OFFICE"
            ? data.autonomyLevel
            : AutonomyLevel.ASSISTIVE,
        dataSensitivity: data.dataSensitivity,
        jurisdictions: data.jurisdictions,
        sourcingType: data.sourcingType,
        vendorName: data.sourcingType === "VENDOR" ? data.vendorName || null : null,
        isAgent: data.isAgent,
      },
      include: {
        businessUnit: { select: { id: true, code: true, name: true } },
        owner: { select: { id: true, name: true } },
      },
    });

    await writeAuditLog(tx, {
      actorId: auth.session.id,
      actorEmail: auth.session.email,
      action: "CREATE_ASSET",
      entityType: "AI_ASSET",
      entityId: asset.id,
      afterState: asset,
    });

    return asset;
  });

  return NextResponse.json({ asset: created }, { status: 201 });
}
