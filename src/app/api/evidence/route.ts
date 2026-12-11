import { NextResponse } from "next/server";
import { randomUUID } from "crypto";
import fs from "fs/promises";
import path from "path";
import { prisma } from "@/lib/prisma";
import { requireApiSession } from "@/lib/auth/session";
import { canAccessAssetForRead, canAccessAssetForWrite } from "@/lib/rbac";
import { resolveEvidenceAsset } from "@/lib/auth/evidence-scope";
import { writeAuditLog } from "@/lib/audit";
import { validateSafeHttpUrl } from "@/lib/security/url-guard";

const UPLOAD_DIR = process.env.UPLOAD_DIR || path.join(process.cwd(), "uploads");
const MAX_FILE_BYTES = 15 * 1024 * 1024; // 15 MB
const MAX_MULTIPART_BODY_BYTES = MAX_FILE_BYTES + 1024 * 1024; // 15 MB file + 1 MB form metadata

async function readBodyWithByteLimit(request: Request, maxBytes: number): Promise<Uint8Array> {
  if (!request.body) {
    return new Uint8Array(0);
  }
  const reader = request.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;

  while (true) {
    const { done, value } = await reader.read();
    if (done) break;
    if (value) {
      total += value.byteLength;
      if (total > maxBytes) {
        await reader.cancel().catch(() => {});
        throw new Error("PAYLOAD_TOO_LARGE");
      }
      chunks.push(value);
    }
  }

  const combined = new Uint8Array(total);
  let offset = 0;
  for (const c of chunks) {
    combined.set(c, offset);
    offset += c.byteLength;
  }
  return combined;
}

export async function GET(request: Request) {
  const auth = await requireApiSession("assets:read");
  if (auth.error) return auth.error;

  const { searchParams } = new URL(request.url);
  const entityType = searchParams.get("entityType") || undefined;
  const entityId = searchParams.get("entityId") || undefined;

  const items = await prisma.evidence.findMany({
    where: {
      ...(entityType ? { entityType } : {}),
      ...(entityId ? { entityId } : {}),
    },
    include: {
      uploadedBy: { select: { id: true, name: true, email: true } },
    },
    orderBy: { createdAt: "desc" },
    take: 200,
  });

  if (auth.session.role === "ASSET_OWNER") {
    const filtered = [];
    for (const item of items) {
      const targetAsset = await resolveEvidenceAsset(item.entityType, item.entityId);
      if (targetAsset && canAccessAssetForRead(auth.session, targetAsset)) {
        filtered.push(item);
      }
    }
    return NextResponse.json({ items: filtered });
  }

  return NextResponse.json({ items });
}

export async function POST(request: Request) {
  const auth = await requireApiSession("evidence:write");
  if (auth.error) return auth.error;

  const contentLengthHeader = request.headers.get("content-length");
  if (contentLengthHeader) {
    const declaredBytes = Number(contentLengthHeader);
    if (Number.isFinite(declaredBytes) && declaredBytes > MAX_MULTIPART_BODY_BYTES) {
      return NextResponse.json({ error: "Request body exceeds maximum upload size of 15 MB." }, { status: 413 });
    }
  }

  const contentType = request.headers.get("content-type") || "";
  let rawBody: Uint8Array;
  try {
    rawBody = await readBodyWithByteLimit(request, MAX_MULTIPART_BODY_BYTES);
  } catch (err) {
    if (err instanceof Error && err.message === "PAYLOAD_TOO_LARGE") {
      return NextResponse.json({ error: "Request body exceeds maximum upload size of 15 MB." }, { status: 413 });
    }
    return NextResponse.json({ error: "Unable to read upload body." }, { status: 400 });
  }
  const boundedRequest = new Response(Buffer.from(rawBody), { headers: request.headers });

  if (contentType.includes("multipart/form-data")) {
    let formData: FormData;
    try {
      formData = await boundedRequest.formData();
    } catch {
      return NextResponse.json({ error: "Malformed multipart form-data body." }, { status: 400 });
    }
    const title = String(formData.get("title") || "").trim();
    const entityType = String(formData.get("entityType") || "ASSET").trim();
    const entityId = String(formData.get("entityId") || "").trim();
    const file = formData.get("file");

    if (!title || !entityId || !(file instanceof File)) {
      return NextResponse.json({ error: "Title, target record, and file are required." }, { status: 400 });
    }
    if (file.size > MAX_FILE_BYTES) {
      return NextResponse.json({ error: "File exceeds maximum size of 15 MB." }, { status: 413 });
    }
    if (auth.session.role === "ASSET_OWNER") {
      const targetAsset = await resolveEvidenceAsset(entityType, entityId);
      if (!targetAsset || !canAccessAssetForWrite(auth.session, targetAsset)) {
        return NextResponse.json({ error: "Forbidden: cannot upload evidence for another owner's or unit's record." }, { status: 403 });
      }
    }

    await fs.mkdir(UPLOAD_DIR, { recursive: true });
    const ext = path.extname(file.name).replace(/[^a-zA-Z0-9.]/g, "");
    const storedName = `${randomUUID()}${ext}`;
    const fullPath = path.join(/*turbopackIgnore: true*/ UPLOAD_DIR, storedName);
    const buffer = Buffer.from(await file.arrayBuffer());
    await fs.writeFile(fullPath, buffer);

    const created = await prisma.$transaction(async (tx) => {
      const ev = await tx.evidence.create({
        data: {
          title,
          type: "FILE",
          filePath: storedName,
          originalFilename: file.name,
          mimeType: file.type || "application/octet-stream",
          fileSize: file.size,
          entityType,
          entityId,
          uploadedById: auth.session.id,
        },
      });
      await writeAuditLog(tx, {
        actorId: auth.session.id,
        actorEmail: auth.session.email,
        action: "UPLOAD_EVIDENCE",
        entityType: "EVIDENCE",
        entityId: ev.id,
        afterState: { title: ev.title, filename: ev.originalFilename, target: `${entityType}:${entityId}` },
      });
      return ev;
    });

    return NextResponse.json({ evidence: created }, { status: 201 });
  }

  let body: Record<string, unknown>;
  try {
    const parsedJson = await boundedRequest.json();
    if (!parsedJson || typeof parsedJson !== "object" || Array.isArray(parsedJson)) {
      return NextResponse.json({ error: "Malformed JSON body." }, { status: 400 });
    }
    body = parsedJson as Record<string, unknown>;
  } catch {
    return NextResponse.json({ error: "Malformed JSON body." }, { status: 400 });
  }
  const title = String(body.title || "").trim();
  const url = String(body.url || "").trim();
  const entityType = String(body.entityType || "ASSET").trim();
  const entityId = String(body.entityId || "").trim();

  if (!title || !url || !entityId) {
    return NextResponse.json({ error: "Title, URL, and target record are required." }, { status: 400 });
  }
  const urlCheck = validateSafeHttpUrl(url, { allowPrivateNetwork: true });
  if (!urlCheck.valid) {
    return NextResponse.json({ error: urlCheck.error || "Only http:// and https:// URLs are allowed." }, { status: 400 });
  }
  if (auth.session.role === "ASSET_OWNER") {
    const targetAsset = await resolveEvidenceAsset(entityType, entityId);
    if (!targetAsset || !canAccessAssetForWrite(auth.session, targetAsset)) {
      return NextResponse.json({ error: "Forbidden: cannot attach evidence for another owner's or unit's record." }, { status: 403 });
    }
  }

  const created = await prisma.$transaction(async (tx) => {
    const ev = await tx.evidence.create({
      data: {
        title,
        type: "LINK",
        url,
        entityType,
        entityId,
        uploadedById: auth.session.id,
      },
    });
    await writeAuditLog(tx, {
      actorId: auth.session.id,
      actorEmail: auth.session.email,
      action: "ATTACH_EVIDENCE_LINK",
      entityType: "EVIDENCE",
      entityId: ev.id,
      afterState: { title: ev.title, url: ev.url, target: `${entityType}:${entityId}` },
    });
    return ev;
  });

  return NextResponse.json({ evidence: created }, { status: 201 });
}
