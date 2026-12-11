import { NextResponse } from "next/server";
import { z } from "zod";
import { ActionStatus } from "@prisma/client";
import { prisma } from "@/lib/prisma";
import { requireApiSession } from "@/lib/auth/session";
import { canAccessAssetForRead, canAccessAssetForWrite, hasPermission } from "@/lib/rbac";
import { writeAuditLog } from "@/lib/audit";

export async function GET() {
  const auth = await requireApiSession("assets:read");
  if (auth.error) return auth.error;

  const actions = await prisma.action.findMany({
    include: {
      asset: { select: { id: true, assetCode: true, name: true, ownerId: true, overseerId: true, businessUnitId: true } },
      owner: { select: { id: true, name: true, email: true } },
    },
    orderBy: { dueDate: "asc" },
  });

  const scoped =
    auth.session.role === "ASSET_OWNER"
      ? actions.filter((a) => a.ownerId === auth.session.id || (a.asset && canAccessAssetForRead(auth.session, a.asset)))
      : actions;

  return NextResponse.json({ actions: scoped });
}

const createActionSchema = z.object({
  title: z.string().min(3),
  description: z.string().optional(),
  assetId: z.string().nullable().optional(),
  ownerId: z.string().min(1),
  dueDate: z.string().min(4),
  sourceType: z.string().default("MANUAL"),
});

export async function POST(request: Request) {
  const auth = await requireApiSession("actions:write");
  if (auth.error) return auth.error;

  const body = await request.json();
  const parsed = createActionSchema.safeParse(body);
  if (!parsed.success) {
    return NextResponse.json({ error: "Invalid action input." }, { status: 400 });
  }

  const data = parsed.data;
  if (data.assetId && auth.session.role === "ASSET_OWNER") {
    const asset = await prisma.aIAsset.findUnique({ where: { id: data.assetId } });
    if (!asset) {
      return NextResponse.json({ error: "AI asset not found." }, { status: 404 });
    }
    if (!canAccessAssetForWrite(auth.session, asset)) {
      return NextResponse.json({ error: "You do not have permission to create actions for assets outside your ownership or business unit." }, { status: 403 });
    }
  }
  const created = await prisma.$transaction(async (tx) => {
    const act = await tx.action.create({
      data: {
        title: data.title.trim(),
        description: data.description?.trim() || null,
        assetId: data.assetId || null,
        ownerId: data.ownerId,
        dueDate: new Date(data.dueDate),
        sourceType: data.sourceType,
      },
      include: {
        asset: { select: { id: true, assetCode: true, name: true } },
        owner: { select: { id: true, name: true } },
      },
    });
    await writeAuditLog(tx, {
      actorId: auth.session.id,
      actorEmail: auth.session.email,
      action: "CREATE_ACTION",
      entityType: "ACTION",
      entityId: act.id,
      afterState: act,
    });
    return act;
  });

  return NextResponse.json({ action: created }, { status: 201 });
}

const patchActionSchema = z.object({
  id: z.string().min(1),
  status: z.nativeEnum(ActionStatus),
});

export async function PATCH(request: Request) {
  const auth = await requireApiSession("actions:write");
  if (auth.error) return auth.error;

  const body = await request.json();
  const parsed = patchActionSchema.safeParse(body);
  if (!parsed.success) {
    return NextResponse.json({ error: "Invalid action status update." }, { status: 400 });
  }

  const before = await prisma.action.findUnique({ where: { id: parsed.data.id } });
  if (!before) {
    return NextResponse.json({ error: "Action not found." }, { status: 404 });
  }
  if (
    before.ownerId !== auth.session.id &&
    !hasPermission(auth.session.role, "aaef:signoff") &&
    !hasPermission(auth.session.role, "admin:config")
  ) {
    return NextResponse.json(
      { error: "Only the assigned action owner, Governance Office, or an Administrator can update this action." },
      { status: 403 },
    );
  }

  const updated = await prisma.$transaction(async (tx) => {
    const act = await tx.action.update({
      where: { id: parsed.data.id },
      data: { status: parsed.data.status },
    });
    await writeAuditLog(tx, {
      actorId: auth.session.id,
      actorEmail: auth.session.email,
      action: "UPDATE_ACTION",
      entityType: "ACTION",
      entityId: act.id,
      beforeState: before,
      afterState: act,
    });
    return act;
  });

  return NextResponse.json({ action: updated });
}
