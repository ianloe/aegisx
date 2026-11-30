import { NextResponse } from "next/server";
import { z } from "zod";
import { FrameDimension, RiskCategory, RiskStatus, RiskTreatment } from "@prisma/client";
import { prisma } from "@/lib/prisma";
import { requireApiSession } from "@/lib/auth/session";
import { canAccessAssetForRead, canAccessAssetForWrite, hasPermission } from "@/lib/rbac";
import { writeAuditLog } from "@/lib/audit";

export async function GET(request: Request) {
  const auth = await requireApiSession("assets:read");
  if (auth.error) return auth.error;

  const { searchParams } = new URL(request.url);
  const assetId = searchParams.get("assetId") || undefined;

  const risks = await prisma.risk.findMany({
    where: assetId ? { assetId } : undefined,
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
      controls: { include: { control: true } },
    },
    orderBy: { riskCode: "asc" },
  });

  return NextResponse.json({
    risks: risks.filter((r) => canAccessAssetForRead(auth.session, r.asset)),
  });
}

const createRiskSchema = z.object({
  riskCode: z.string().optional(),
  assetId: z.string().min(1),
  frameDimension: z.nativeEnum(FrameDimension).nullable().optional(),
  title: z.string().min(3),
  description: z.string().min(4),
  category: z.nativeEnum(RiskCategory),
  cause: z.string().min(2),
  impactDescription: z.string().min(2),
  inherentLikelihood: z.number().int().min(1).max(5),
  inherentImpact: z.number().int().min(1).max(5),
  residualLikelihood: z.number().int().min(1).max(5),
  residualImpact: z.number().int().min(1).max(5),
  financialExposure: z.number().nonnegative().nullable().optional(),
  ownerId: z.string().min(1),
  treatment: z.nativeEnum(RiskTreatment),
  reviewDate: z.string().min(4),
  status: z.nativeEnum(RiskStatus).default("OPEN"),
  controlIds: z.array(z.string()).default([]),
});

export async function POST(request: Request) {
  const auth = await requireApiSession("risks:write");
  if (auth.error) return auth.error;

  const body = await request.json();
  const parsed = createRiskSchema.safeParse(body);
  if (!parsed.success) {
    return NextResponse.json({ error: "Invalid risk input.", details: parsed.error.flatten() }, { status: 400 });
  }

  const data = parsed.data;
  const targetAsset = await prisma.aIAsset.findUnique({ where: { id: data.assetId } });
  if (!targetAsset) {
    return NextResponse.json({ error: "AI asset not found." }, { status: 404 });
  }
  if (!canAccessAssetForWrite(auth.session, targetAsset)) {
    return NextResponse.json({ error: "You do not have permission to create risks for assets outside your ownership or business unit." }, { status: 403 });
  }
  let riskCode = data.riskCode?.trim();
  if (!riskCode) {
    const seqRows = await prisma.$queryRaw<Array<{ n: number }>>`SELECT nextval('risk_code_seq')::int AS n`;
    const nextNum = seqRows[0]?.n ?? 1;
    riskCode = `RSK-${String(nextNum).padStart(3, "0")}`;
  }

  const created = await prisma.$transaction(async (tx) => {
    const risk = await tx.risk.create({
      data: {
        riskCode,
        assetId: data.assetId,
        frameDimension: data.frameDimension ?? null,
        title: data.title.trim(),
        description: data.description.trim(),
        category: data.category,
        cause: data.cause.trim(),
        impactDescription: data.impactDescription.trim(),
        inherentLikelihood: data.inherentLikelihood,
        inherentImpact: data.inherentImpact,
        residualLikelihood: data.residualLikelihood,
        residualImpact: data.residualImpact,
        financialExposure: data.financialExposure ?? data.residualLikelihood * data.residualImpact * 10000,
        ownerId: data.ownerId,
        treatment: data.treatment,
        reviewDate: new Date(data.reviewDate),
        status: data.status,
        controls: {
          create: data.controlIds.map((controlId) => ({ controlId })),
        },
      },
      include: {
        asset: { select: { id: true, assetCode: true, name: true } },
        owner: { select: { id: true, name: true } },
      },
    });

    await writeAuditLog(tx, {
      actorId: auth.session.id,
      actorEmail: auth.session.email,
      action: "CREATE_RISK",
      entityType: "RISK",
      entityId: risk.id,
      afterState: risk,
    });

    return risk;
  });

  return NextResponse.json({ risk: created }, { status: 201 });
}

const patchRiskSchema = z.object({
  id: z.string().min(1),
  residualLikelihood: z.number().int().min(1).max(5).optional(),
  residualImpact: z.number().int().min(1).max(5).optional(),
  status: z.nativeEnum(RiskStatus).optional(),
  treatment: z.nativeEnum(RiskTreatment).optional(),
  financialExposure: z.number().nonnegative().nullable().optional(),
});

export async function PATCH(request: Request) {
  const auth = await requireApiSession("risks:write");
  if (auth.error) return auth.error;

  const body = await request.json();
  const parsed = patchRiskSchema.safeParse(body);
  if (!parsed.success) {
    return NextResponse.json({ error: "Invalid risk update." }, { status: 400 });
  }

  const before = await prisma.risk.findUnique({
    where: { id: parsed.data.id },
    include: { asset: true },
  });
  if (!before) {
    return NextResponse.json({ error: "Risk not found." }, { status: 404 });
  }
  if (!canAccessAssetForWrite(auth.session, before.asset)) {
    return NextResponse.json({ error: "You do not have permission to modify risks outside your ownership or business unit." }, { status: 403 });
  }
  const isClosingOrReducing =
    (parsed.data.status === "CLOSED" && before.status !== "CLOSED") ||
    (parsed.data.status === "ACCEPTED" && before.status !== "ACCEPTED") ||
    (parsed.data.treatment === "ACCEPT" && before.treatment !== "ACCEPT") ||
    (parsed.data.residualLikelihood !== undefined && parsed.data.residualLikelihood < before.residualLikelihood) ||
    (parsed.data.residualImpact !== undefined && parsed.data.residualImpact < before.residualImpact);
  if (isClosingOrReducing && !hasPermission(auth.session.role, "aaef:signoff")) {
    return NextResponse.json(
      { error: "Governance Office or Administrator approval is required to close a risk or reduce residual risk scores." },
      { status: 403 },
    );
  }

  const updated = await prisma.$transaction(async (tx) => {
    const risk = await tx.risk.update({
      where: { id: parsed.data.id },
      data: {
        residualLikelihood: parsed.data.residualLikelihood ?? before.residualLikelihood,
        residualImpact: parsed.data.residualImpact ?? before.residualImpact,
        status: parsed.data.status ?? before.status,
        treatment: parsed.data.treatment ?? before.treatment,
        financialExposure:
          parsed.data.financialExposure !== undefined ? parsed.data.financialExposure : before.financialExposure,
      },
    });
    await writeAuditLog(tx, {
      actorId: auth.session.id,
      actorEmail: auth.session.email,
      action: "UPDATE_RISK",
      entityType: "RISK",
      entityId: risk.id,
      beforeState: before,
      afterState: risk,
    });
    return risk;
  });

  return NextResponse.json({ risk: updated });
}
