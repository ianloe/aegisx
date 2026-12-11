import { NextResponse } from "next/server";
import { clearSessionCookie, getSession } from "@/lib/auth/session";
import { prisma } from "@/lib/prisma";
import { writeAuditLog } from "@/lib/audit";

export async function POST() {
  const session = await getSession();
  if (session) {
    await prisma.$transaction(async (tx) => {
      await tx.user.update({
        where: { id: session.id },
        data: { sessionVersion: { increment: 1 } },
      });
      await writeAuditLog(tx, {
        actorId: session.id,
        actorEmail: session.email,
        action: "LOGOUT",
        entityType: "USER",
        entityId: session.id,
      });
    });
  }
  await clearSessionCookie();
  return NextResponse.json({ ok: true });
}
