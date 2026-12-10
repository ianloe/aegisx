import { NextRequest } from "next/server";
import { afterEach, describe, expect, it, vi } from "vitest";

const { mockSession } = vi.hoisted(() => ({
  mockSession: vi.fn(),
}));

vi.mock("../auth/session", () => ({
  requireApiSession: async () => {
    const s = await mockSession();
    return s ? { session: s } : { error: Response.json({ error: "Auth required" }, { status: 401 }) };
  },
}));

vi.mock("../prisma", () => ({
  prisma: {},
}));

import { proxy } from "../../proxy";
import { getRpInfo } from "../auth/passkey";
import { decryptSecret, encryptSecret } from "../security/secret-crypto";
import { safePinnedFetch } from "../security/url-guard";
import { POST as postEvidence } from "../../app/api/evidence/route";

describe("Task 6: Hardening Controls", () => {
  const prevNodeEnv = process.env.NODE_ENV;
  const prevAppOrigin = process.env.APP_ORIGIN;
  const prevEncKey = process.env.ENCRYPTION_KEY;
  const prevSessSecret = process.env.SESSION_SECRET;

  afterEach(() => {
    vi.unstubAllEnvs();
    if (prevAppOrigin === undefined) delete process.env.APP_ORIGIN;
    else process.env.APP_ORIGIN = prevAppOrigin;
    if (prevEncKey === undefined) delete process.env.ENCRYPTION_KEY;
    else process.env.ENCRYPTION_KEY = prevEncKey;
    if (prevSessSecret === undefined) delete process.env.SESSION_SECRET;
    else process.env.SESSION_SECRET = prevSessSecret;
    void prevNodeEnv;
  });

  it("sets per-request CSP nonce without unsafe-inline in script-src and rejects missing APP_ORIGIN in production", () => {
    vi.stubEnv("NODE_ENV", "production");
    process.env.APP_ORIGIN = "https://aegis.example.org";

    const req1 = new NextRequest("https://aegis.example.org/assets", { method: "GET" });
    const res1 = proxy(req1);
    const csp1 = res1.headers.get("content-security-policy") || "";
    expect(csp1).toContain("script-src 'self' 'nonce-");
    expect(csp1).not.toContain("script-src 'self' 'unsafe-inline'");

    const req2 = new NextRequest("https://aegis.example.org/assets", { method: "GET" });
    const res2 = proxy(req2);
    expect(res2.headers.get("content-security-policy")).not.toBe(csp1);

    delete process.env.APP_ORIGIN;
    const apiReq = new NextRequest("https://aegis.example.org/api/assets", {
      method: "POST",
      headers: { origin: "https://aegis.example.org", host: "aegis.example.org" },
    });
    expect(proxy(apiReq).status).toBe(500);
    expect(() => getRpInfo(new Request("https://aegis.example.org/api/auth/passkey/options"))).toThrow();
  });

  it("requires ENCRYPTION_KEY for new encryption in production while keeping SESSION_SECRET decrypt fallback", () => {
    delete process.env.ENCRYPTION_KEY;
    process.env.SESSION_SECRET = "s".repeat(64);
    vi.stubEnv("NODE_ENV", "development");
    const legacyCipher = encryptSecret("my-legacy-totp-secret");

    vi.stubEnv("NODE_ENV", "production");
    expect(() => encryptSecret("new-secret")).toThrow();
    expect(decryptSecret(legacyCipher)).toBe("my-legacy-totp-secret");
  });

  it("rejects private/metadata outbound URLs in safePinnedFetch before connecting", async () => {
    await expect(safePinnedFetch("http://169.254.169.254/latest/meta-data")).rejects.toThrow();
    await expect(safePinnedFetch("http://127.0.0.1:8080/hook")).rejects.toThrow();
  });

  it("enforces streaming upload size limit in POST /api/evidence even when Content-Length is spoofed", async () => {
    mockSession.mockResolvedValue({
      id: "u-admin",
      email: "admin@example.org",
      name: "Admin",
      role: "ADMIN",
      businessUnitId: null,
    });

    const oversizedChunk = new Uint8Array(17 * 1024 * 1024); // 17 MB > 16 MB limit
    const stream = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(oversizedChunk);
        controller.close();
      },
    });

    const req = new Request("http://localhost/api/evidence", {
      method: "POST",
      headers: {
        "content-type": "application/json",
        "content-length": "100", // Spoofed small Content-Length
      },
      body: stream,
      // @ts-expect-error Node fetch duplex option for streaming Request
      duplex: "half",
    });

    const res = await postEvidence(req);
    expect(res.status).toBe(413);
  });
});
