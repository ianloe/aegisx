import crypto from "crypto";
import { NextResponse } from "next/server";
import { z } from "zod";
import { prisma } from "@/lib/prisma";
import { requireApiSession } from "@/lib/auth/session";
import { writeAuditLog } from "@/lib/audit";

function hashToken(raw: string): string {
  return crypto.createHash("sha256").update(raw).digest("hex");
}

export async function GET() {
  const auth = await requireApiSession("admin:config");
  if (auth.error) return auth.error;

  const keys = await prisma.telemetryApiKey.findMany({
    select: {
      id: true,
      name: true,
      keyPrefix: true,
      isActive: true,
      allowedAssetCodes: true,
      expiresAt: true,
      maxBenefitAmount: true,
      lastUsedAt: true,
      createdAt: true,
      createdBy: { select: { id: true, name: true, email: true } },
    },
    orderBy: { createdAt: "desc" },
  });

  return NextResponse.json({ keys });
}

const createKeySchema = z.object({
  name: z.string().trim().min(2).max(80),
  allowedAssetCodes: z.array(z.string().trim().min(1)).min(1),
  expiresInDays: z.number().int().min(1).max(3650).default(90),
  maxBenefitAmount: z.number().positive().max(100_000_000).optional(),
});

export async function POST(request: Request) {
  const auth = await requireApiSession("admin:config");
  if (auth.error) return auth.error;

  const body = await request.json();
  const parsed = createKeySchema.safeParse(body);
  if (!parsed.success) {
    return NextResponse.json(
      { error: "Invalid telemetry key configuration. An explicit asset scope is required." },
      { status: 400 },
    );
  }

  const normalizedCodes = Array.from(new Set(parsed.data.allowedAssetCodes));
  if (normalizedCodes.includes("*") && normalizedCodes.length > 1) {
    return NextResponse.json(
      { error: "Specify either '*' (all assets) or specific asset codes, not both." },
      { status: 400 },
    );
  }
  const specificCodes = normalizedCodes.filter((c) => c !== "*");
  if (specificCodes.length > 0) {
    const matchedAssets = await prisma.aIAsset.findMany({
      where: { assetCode: { in: specificCodes } },
      select: { assetCode: true },
    });
    const foundSet = new Set(matchedAssets.map((a) => a.assetCode));
    const unknown = specificCodes.filter((c) => !foundSet.has(c));
    if (unknown.length > 0) {
      return NextResponse.json(
        { error: `Unknown asset code(s): ${unknown.join(", ")}.` },
        { status: 400 },
      );
    }
  }

  const rawSecret = `aegis_${crypto.randomBytes(24).toString("hex")}`;
  const keyPrefix = rawSecret.slice(0, 14);
  const keyHash = hashToken(rawSecret);
  const expiresAt = parsed.data.expiresInDays
    ? new Date(Date.now() + parsed.data.expiresInDays * 86400_000)
    : null;

  const created = await prisma.$transaction(async (tx) => {
    const key = await tx.telemetryApiKey.create({
      data: {
        name: parsed.data.name,
        keyPrefix,
        keyHash,
        allowedAssetCodes: normalizedCodes,
        expiresAt,
        maxBenefitAmount: parsed.data.maxBenefitAmount ?? null,
        createdById: auth.session.id,
      },
      select: {
        id: true,
        name: true,
        keyPrefix: true,
        isActive: true,
        allowedAssetCodes: true,
        expiresAt: true,
        maxBenefitAmount: true,
        lastUsedAt: true,
        createdAt: true,
        createdBy: { select: { id: true, name: true, email: true } },
      },
    });
    await writeAuditLog(tx, {
      actorId: auth.session.id,
      actorEmail: auth.session.email,
      action: "CREATE_TELEMETRY_KEY",
      entityType: "TELEMETRY_API_KEY",
      entityId: key.id,
      afterState: {
        name: key.name,
        keyPrefix: key.keyPrefix,
        allowedAssetCodes: key.allowedAssetCodes,
        expiresAt: key.expiresAt,
        maxBenefitAmount: key.maxBenefitAmount,
      },
    });
    return key;
  });

  return NextResponse.json({ key: created, plaintextToken: rawSecret }, { status: 201 });
}

export async function DELETE(request: Request) {
  const auth = await requireApiSession("admin:config");
  if (auth.error) return auth.error;

  const { searchParams } = new URL(request.url);
  const id = searchParams.get("id");
  if (!id) {
    return NextResponse.json({ error: "Key ID is required." }, { status: 400 });
  }

  const existing = await prisma.telemetryApiKey.findUnique({ where: { id } });
  if (!existing) {
    return NextResponse.json({ error: "Key not found." }, { status: 404 });
  }

  await prisma.$transaction(async (tx) => {
    await tx.telemetryApiKey.update({
      where: { id },
      data: { isActive: false },
    });
    await writeAuditLog(tx, {
      actorId: auth.session.id,
      actorEmail: auth.session.email,
      action: "REVOKE_TELEMETRY_KEY",
      entityType: "TELEMETRY_API_KEY",
      entityId: id,
      beforeState: { isActive: existing.isActive },
      afterState: { isActive: false },
    });
  });

  return NextResponse.json({ revokedId: id });
}
