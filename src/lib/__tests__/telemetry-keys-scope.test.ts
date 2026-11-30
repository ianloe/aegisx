import { beforeEach, describe, expect, it, vi } from "vitest";

const { mockSession, mockAssetFindMany, mockKeyCreate, mockAuditCreate } = vi.hoisted(() => ({
  mockSession: vi.fn(),
  mockAssetFindMany: vi.fn(),
  mockKeyCreate: vi.fn(),
  mockAuditCreate: vi.fn(),
}));

vi.mock("../auth/session", () => ({
  requireApiSession: async () => {
    const s = await mockSession();
    return s ? { session: s } : { error: Response.json({ error: "Auth required" }, { status: 401 }) };
  },
}));

vi.mock("../prisma", () => ({
  prisma: {
    aIAsset: { findMany: mockAssetFindMany },
    $transaction: vi.fn(async (fn: (tx: unknown) => Promise<unknown>) =>
      fn({
        $executeRaw: vi.fn(async () => 1),
        telemetryApiKey: { create: mockKeyCreate },
        auditLogEntry: { findFirst: vi.fn(async () => null), create: mockAuditCreate },
      }),
    ),
  },
}));

import { POST as postTelemetryKey } from "../../app/api/telemetry/keys/route";

describe("Task 3: Telemetry Key Explicit Asset Scope", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mockSession.mockResolvedValue({
      id: "u-admin",
      email: "admin@example.org",
      name: "Admin",
      role: "ADMIN",
      businessUnitId: null,
    });
    mockAuditCreate.mockResolvedValue({ id: "aud-1" });
    mockKeyCreate.mockImplementation(async ({ data }: { data: { allowedAssetCodes: string[] } }) => ({
      id: "key-1",
      name: "Prod Key",
      keyPrefix: "aegis_12345678",
      isActive: true,
      allowedAssetCodes: data.allowedAssetCodes,
      expiresAt: new Date(),
      maxBenefitAmount: null,
      lastUsedAt: null,
      createdAt: new Date(),
      createdBy: { id: "u-admin", name: "Admin", email: "admin@example.org" },
    }));
  });

  it("rejects missing or empty allowedAssetCodes", async () => {
    const missing = await postTelemetryKey(
      new Request("http://localhost/api/telemetry/keys", {
        method: "POST",
        body: JSON.stringify({ name: "No Scope Key" }),
      }),
    );
    expect(missing.status).toBe(400);

    const empty = await postTelemetryKey(
      new Request("http://localhost/api/telemetry/keys", {
        method: "POST",
        body: JSON.stringify({ name: "Empty Scope Key", allowedAssetCodes: [] }),
      }),
    );
    expect(empty.status).toBe(400);
  });

  it("rejects unknown asset codes and accepts valid explicit codes or deliberate '*'", async () => {
    mockAssetFindMany.mockResolvedValue([{ assetCode: "AI-001" }]);
    const unknown = await postTelemetryKey(
      new Request("http://localhost/api/telemetry/keys", {
        method: "POST",
        body: JSON.stringify({ name: "Bad Code Key", allowedAssetCodes: ["AI-001", "AI-UNKNOWN"] }),
      }),
    );
    expect(unknown.status).toBe(400);

    const validSpecific = await postTelemetryKey(
      new Request("http://localhost/api/telemetry/keys", {
        method: "POST",
        body: JSON.stringify({ name: "Scoped Key", allowedAssetCodes: ["AI-001"] }),
      }),
    );
    expect(validSpecific.status).toBe(201);

    const validAll = await postTelemetryKey(
      new Request("http://localhost/api/telemetry/keys", {
        method: "POST",
        body: JSON.stringify({ name: "All Assets Key", allowedAssetCodes: ["*"] }),
      }),
    );
    expect(validAll.status).toBe(201);
  });
});
