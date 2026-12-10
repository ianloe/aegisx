import { NextResponse } from "next/server";
import fs from "fs/promises";
import path from "path";
import { prisma } from "@/lib/prisma";
import { requireApiSession } from "@/lib/auth/session";
import { canAccessAssetForRead } from "@/lib/rbac";
import { resolveEvidenceAsset } from "@/lib/auth/evidence-scope";

const UPLOAD_DIR = process.env.UPLOAD_DIR || path.join(process.cwd(), "uploads");

export async function GET(_request: Request, context: { params: Promise<{ id: string }> }) {
  const auth = await requireApiSession("assets:read");
  if (auth.error) return auth.error;

  const { id } = await context.params;
  const item = await prisma.evidence.findUnique({ where: { id } });
  if (!item || item.type !== "FILE" || !item.filePath) {
    return NextResponse.json({ error: "File evidence not found." }, { status: 404 });
  }
  if (auth.session.role === "ASSET_OWNER") {
    const targetAsset = await resolveEvidenceAsset(item.entityType, item.entityId);
    if (!targetAsset || !canAccessAssetForRead(auth.session, targetAsset)) {
      return NextResponse.json({ error: "Forbidden: evidence belongs to another owner or business unit." }, { status: 403 });
    }
  }

  const safeName = path.basename(item.filePath);
  const fullPath = path.join(/*turbopackIgnore: true*/ UPLOAD_DIR, safeName);

  try {
    const fileBuffer = await fs.readFile(/*turbopackIgnore: true*/ fullPath);
    const safeDownloadName = (item.originalFilename || safeName).replace(/[\r\n\x00-\x1f\x7f"\\]/g, "_");
    return new NextResponse(fileBuffer, {
      headers: {
        "Content-Type": item.mimeType || "application/octet-stream",
        "Content-Disposition": `attachment; filename="${safeDownloadName}"`,
        "X-Content-Type-Options": "nosniff",
        "Content-Security-Policy": "sandbox",
      },
    });
  } catch {
    return NextResponse.json({ error: "Stored file missing from volume." }, { status: 404 });
  }
}
