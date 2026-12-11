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
import { canAccessAssetForRead, canAccessAssetForWrite } from "@/lib/rbac";
import { writeAuditLog } from "@/lib/audit";
import { getAssetTypes, normalizeAssetTypeCode } from "@/lib/governance/asset-types";

export async function GET(_request: Request, context: { params: Promise<{ id: string }> }) {
  const auth = await requireApiSession("assets:read");
  if (auth.error) return auth.error;

  const { id } = await context.params;
  const asset = await prisma.aIAsset.findUnique({
    where: { id },
    include: {
      businessUnit: true,
      owner: { select: { id: true, name: true, email: true } },
      overseer: { select: { id: true, name: true, email: true } },
      frameAssessments: {
        orderBy: { assessedAt: "desc" },
        include: {
          assessor: { select: { id: true, name: true } },
          scores: { include: { criterion: true } },
        },
      },
      authorityRules: { orderBy: [{ version: "desc" }, { createdAt: "desc" }] },
      aaefAppraisals: {
        orderBy: { dueDate: "desc" },
        include: {
          assignedProfile: true,
          overrideProfile: true,
          dimensionScores: true,
        },
      },
      boundaryBreaches: { orderBy: { occurredAt: "desc" } },
      risks: { orderBy: { riskCode: "asc" } },
      incidents: { orderBy: { occurredAt: "desc" } },
      costItems: { orderBy: { quarter: "asc" } },
      benefitItems: { orderBy: { quarter: "asc" } },
      actions: { orderBy: { dueDate: "asc" }, include: { owner: { select: { id: true, name: true } } } },
    },
  });

  if (!asset) {
    return NextResponse.json({ error: "AI asset not found." }, { status: 404 });
  }
  if (!canAccessAssetForRead(auth.session, asset)) {
    return NextResponse.json({ error: "Forbidden: asset belongs to another owner or business unit." }, { status: 403 });
  }

  return NextResponse.json({ asset });
}

const updateAssetSchema = z.object({
  name: z.string().min(2).optional(),
  description: z.string().min(4).optional(),
  assetType: z.string().trim().min(2).max(64).optional(),
  businessUnitId: z.string().min(1).optional(),
  country: z.string().min(2).optional(),
  ownerId: z.string().nullable().optional(),
  overseerId: z.string().nullable().optional(),
  escalationPath: z.string().nullable().optional(),
  rolesLastReviewedAt: z.string().datetime().nullable().optional(),
  lifecycleStage: z.nativeEnum(LifecycleStage).optional(),
  autonomyLevel: z.nativeEnum(AutonomyLevel).optional(),
  dataSensitivity: z.nativeEnum(DataSensitivity).optional(),
  jurisdictions: z.array(z.string().min(1)).optional(),
  sourcingType: z.nativeEnum(SourcingType).optional(),
  vendorName: z.string().nullable().optional(),
  isAgent: z.boolean().optional(),
});

export async function PATCH(request: Request, context: { params: Promise<{ id: string }> }) {
  const auth = await requireApiSession("assets:write");
  if (auth.error) return auth.error;

  const { id } = await context.params;
  const before = await prisma.aIAsset.findUnique({ where: { id } });
  if (!before) {
    return NextResponse.json({ error: "AI asset not found." }, { status: 404 });
  }
  if (!canAccessAssetForWrite(auth.session, before)) {
    return NextResponse.json({ error: "You do not have permission to modify assets outside your ownership or business unit." }, { status: 403 });
  }

  const body = await request.json();
  const parsed = updateAssetSchema.safeParse(body);
  if (!parsed.success) {
    return NextResponse.json({ error: "Invalid update payload.", details: parsed.error.flatten() }, { status: 400 });
  }

  const data = parsed.data;
  if (
    (data.lifecycleStage !== undefined && data.lifecycleStage !== before.lifecycleStage) ||
    (data.autonomyLevel !== undefined && data.autonomyLevel !== before.autonomyLevel)
  ) {
    return NextResponse.json(
      { error: "Lifecycle stage and autonomy level can only be changed through an approved Stage-Gate request." },
      { status: 400 },
    );
  }
  if (
    auth.session.role === "ASSET_OWNER" &&
    ((data.isAgent !== undefined && data.isAgent !== before.isAgent) ||
      (data.dataSensitivity !== undefined && data.dataSensitivity !== before.dataSensitivity) ||
      (data.businessUnitId !== undefined && data.businessUnitId !== before.businessUnitId) ||
      (data.ownerId !== undefined && data.ownerId !== before.ownerId) ||
      (data.overseerId !== undefined && data.overseerId !== before.overseerId))
  ) {
    return NextResponse.json(
      { error: "Governance Office or Administrator approval is required to change isAgent, dataSensitivity, businessUnit, owner, or overseer." },
      { status: 403 },
    );
  }

  const effectiveOwnerId =
    data.ownerId !== undefined ? data.ownerId?.trim() || null : before.ownerId;
  if (!effectiveOwnerId) {
    return NextResponse.json(
      { error: "An Accountable Owner (ownerId) is required and cannot be cleared." },
      { status: 400 },
    );
  }
  const effectiveOverseerId =
    data.overseerId !== undefined ? data.overseerId?.trim() || null : before.overseerId;
  if (effectiveOverseerId && effectiveOwnerId === effectiveOverseerId) {
    return NextResponse.json(
      { error: "The Accountable Owner and Human Overseer must be distinct individuals." },
      { status: 400 },
    );
  }

  let nextAssetType = before.assetType;
  if (data.assetType !== undefined) {
    const normalizedRequested = normalizeAssetTypeCode(data.assetType);
    const normalizedBefore = normalizeAssetTypeCode(before.assetType);
    if (normalizedRequested !== normalizedBefore) {
      const configuredTypes = await getAssetTypes();
      if (!normalizedRequested || !configuredTypes.some((t) => t.code === normalizedRequested)) {
        return NextResponse.json(
          { error: `Invalid assetType "${data.assetType}". Choose one of the configured AI asset types.` },
          { status: 400 },
        );
      }
      nextAssetType = normalizedRequested;
    }
  }

  const effectiveSourcingType = data.sourcingType ?? before.sourcingType;
  const normalizedVendorName =
    effectiveSourcingType === "VENDOR"
      ? data.vendorName !== undefined
        ? data.vendorName?.trim() || null
        : before.vendorName
      : null;

  const updated = await prisma.$transaction(async (tx) => {
    const asset = await tx.aIAsset.update({
      where: { id },
      data: {
        ...data,
        assetType: nextAssetType,
        ownerId: effectiveOwnerId,
        overseerId: effectiveOverseerId,
        ...(data.name !== undefined ? { name: data.name.trim() } : {}),
        ...(data.description !== undefined ? { description: data.description.trim() } : {}),
        ...(data.country !== undefined ? { country: data.country.trim() } : {}),
        ...(data.escalationPath !== undefined
          ? { escalationPath: data.escalationPath?.trim() || null }
          : {}),
        vendorName: normalizedVendorName,
        rolesLastReviewedAt:
          data.rolesLastReviewedAt !== undefined
            ? data.rolesLastReviewedAt
              ? new Date(data.rolesLastReviewedAt)
              : null
            : before.rolesLastReviewedAt,
      },
    });
    await writeAuditLog(tx, {
      actorId: auth.session.id,
      actorEmail: auth.session.email,
      action: "UPDATE_ASSET",
      entityType: "AI_ASSET",
      entityId: asset.id,
      beforeState: before,
      afterState: asset,
    });
    return asset;
  });

  return NextResponse.json({ asset: updated });
}

export async function DELETE(_request: Request, context: { params: Promise<{ id: string }> }) {
  const auth = await requireApiSession("admin:config");
  if (auth.error) return auth.error;

  const { id } = await context.params;
  const before = await prisma.aIAsset.findUnique({ where: { id } });
  if (!before) {
    return NextResponse.json({ error: "AI asset not found." }, { status: 404 });
  }

  await prisma.$transaction(async (tx) => {
    await tx.aIAsset.delete({ where: { id } });
    await writeAuditLog(tx, {
      actorId: auth.session.id,
      actorEmail: auth.session.email,
      action: "DELETE_ASSET",
      entityType: "AI_ASSET",
      entityId: id,
      beforeState: before,
    });
  });

  return NextResponse.json({ ok: true });
}
