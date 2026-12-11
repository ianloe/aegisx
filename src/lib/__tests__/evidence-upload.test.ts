import fs from "fs/promises";
import os from "os";
import path from "path";
import { NextRequest } from "next/server";
import { afterAll, beforeEach, describe, expect, it, vi } from "vitest";

const { mockSession, mockPrisma, tmpUploadDir } = vi.hoisted(() => ({
  mockSession: vi.fn(),
  mockPrisma: {
    evidence: {
      create: vi.fn(),
    },
    auditLogEntry: {
      findFirst: vi.fn(),
      create: vi.fn(),
    },
    $transaction: vi.fn(),
    $executeRaw: vi.fn(),
  },
  tmpUploadDir: "/tmp/aegis-evidence-test-uploads",
}));

vi.mock("../auth/session", () => ({
  requireApiSession: async () => {
    const s = await mockSession();
    return s ? { session: s } : { error: Response.json({ error: "Auth required" }, { status: 401 }) };
  },
}));

vi.mock("../prisma", () => ({
  prisma: mockPrisma,
}));

import { proxy } from "../../proxy";
import { POST as postEvidence } from "../../app/api/evidence/route";

describe("Task 3: Evidence upload size limits & malformed body handling", () => {
  const prevUploadDir = process.env.UPLOAD_DIR;

  beforeEach(() => {
    vi.clearAllMocks();
    process.env.UPLOAD_DIR = tmpUploadDir;
    mockSession.mockResolvedValue({
      id: "u-admin",
      email: "admin@example.org",
      name: "Admin",
      role: "ADMIN",
      businessUnitId: null,
    });
    mockPrisma.$transaction.mockImplementation(async (fn: (tx: typeof mockPrisma) => Promise<unknown>) =>
      fn(mockPrisma),
    );
    mockPrisma.auditLogEntry.findFirst.mockResolvedValue(null);
    mockPrisma.auditLogEntry.create.mockResolvedValue({ id: "aud-1" });
    mockPrisma.evidence.create.mockImplementation(async ({ data }: { data: Record<string, unknown> }) => ({
      id: "ev-1",
      ...data,
    }));
  });

  afterAll(async () => {
    if (prevUploadDir === undefined) delete process.env.UPLOAD_DIR;
    else process.env.UPLOAD_DIR = prevUploadDir;
    await fs.rm(tmpUploadDir, { recursive: true, force: true });
    await fs.rm(path.join(os.tmpdir(), "aegis-evidence-test-uploads"), { recursive: true, force: true }).catch(() => {});
  });

  it("uploads a 14 MB file successfully", async () => {
    const fourteenMb = new Uint8Array(14 * 1024 * 1024);
    const form = new FormData();
    form.set("title", "14 MB Evidence");
    form.set("entityType", "ASSET");
    form.set("entityId", "asset-1");
    form.set("file", new File([fourteenMb], "large-report.bin", { type: "application/octet-stream" }));

    const res = await postEvidence(
      new Request("http://localhost/api/evidence", {
        method: "POST",
        body: form,
      }),
    );
    expect(res.status).toBe(201);
  });

  it("returns 413 for a 20 MB body in route and proxy", async () => {
    const twentyMb = new Uint8Array(20 * 1024 * 1024);
    const res = await postEvidence(
      new Request("http://localhost/api/evidence", {
        method: "POST",
        headers: { "content-type": "multipart/form-data; boundary=----test" },
        body: twentyMb,
      }),
    );
    expect(res.status).toBe(413);

    const proxyRes = proxy(
      new NextRequest("http://localhost/api/evidence", {
        method: "POST",
        headers: {
          "content-length": String(20 * 1024 * 1024),
        },
      }),
    );
    expect(proxyRes.status).toBe(413);
  });

  it("returns 413 for a 40 MB chunked stream with no Content-Length without buffering all 40 MB", async () => {
    let chunksSent = 0;
    const chunk = new Uint8Array(1024 * 1024);
    const stream = new ReadableStream<Uint8Array>({
      pull(controller) {
        if (chunksSent >= 40) {
          controller.close();
          return;
        }
        chunksSent += 1;
        controller.enqueue(chunk);
      },
    });

    const res = await postEvidence(
      new Request("http://localhost/api/evidence", {
        method: "POST",
        headers: { "content-type": "multipart/form-data; boundary=----test" },
        body: stream,
        duplex: "half",
      } as RequestInit),
    );
    expect(res.status).toBe(413);
    expect(chunksSent).toBeLessThan(20);
  });

  it("returns 400 (never 500) for malformed multipart and malformed JSON bodies", async () => {
    const badMultipart = await postEvidence(
      new Request("http://localhost/api/evidence", {
        method: "POST",
        headers: { "content-type": "multipart/form-data; boundary=----missing" },
        body: "not valid multipart",
      }),
    );
    expect(badMultipart.status).toBe(400);

    const badJson = await postEvidence(
      new Request("http://localhost/api/evidence", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: "{bad-json",
      }),
    );
    expect(badJson.status).toBe(400);
  });
});
